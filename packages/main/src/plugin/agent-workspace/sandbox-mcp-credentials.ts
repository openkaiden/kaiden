/**********************************************************************
 * Copyright (C) 2026 Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 ***********************************************************************/

import { readFile, writeFile } from 'node:fs/promises';

import type { OpenShellClient } from '@ai-openshell/sdk';
import { type Provider, ProviderCredentialRefreshStrategy, ProviderProfileCategory } from '@ai-openshell/sdk/raw';
import { inject, injectable, postConstruct, preDestroy } from 'inversify';

import { MCPManager } from '/@/plugin/mcp/mcp-manager.js';
import { MCPOAuthManager } from '/@/plugin/mcp/mcp-oauth-manager.js';
import { MCPRegistry } from '/@/plugin/mcp/mcp-registry.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import type { IDisposable } from '/@api/disposable.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';

interface McpServer {
  url: string;
}

export interface SandboxMcpCredential {
  /** URL of the MCP server the credential is for */
  url: string;
  /** name of the OpenShell provider, to attach to the sandbox */
  provider: string;
  envVar: string;
  /** stands for the token in the agent configuration until the sandbox gives its placeholder */
  marker: string;
}

/**
 * Gives the agent of a sandbox access to remote MCP servers that need a token,
 * without the token entering the sandbox: each token is an OpenShell provider
 * bound to the host of its server. The agent configuration only holds a
 * placeholder that the sandbox proxy replaces on the wire.
 */
@injectable()
export class SandboxMcpCredentials {
  // provider configuration keys telling which server and sandbox a provider belongs to
  private static readonly PROVIDER_URL_CONFIG_KEY = 'mcp-url';
  private static readonly PROVIDER_SANDBOX_CONFIG_KEY = 'mcp-sandbox';

  #subscriptions: IDisposable[] = [];
  #reachableGateways = new Set<string>();
  // ponytail: one global queue, per-server queues if it ever contends
  #queue: Promise<void> = Promise.resolve();

  constructor(
    @inject(OpenshellSdkClientManager)
    private readonly sdkClientManager: OpenshellSdkClientManager,
    @inject(OpenshellGatewayStateManager)
    private readonly gatewayStateManager: OpenshellGatewayStateManager,
    @inject(OpenshellNetworkPolicy)
    private readonly networkPolicy: OpenshellNetworkPolicy,
    @inject(MCPOAuthManager)
    private readonly oauthManager: MCPOAuthManager,
    @inject(MCPManager)
    private readonly mcpManager: MCPManager,
    @inject(MCPRegistry)
    private readonly mcpRegistry: MCPRegistry,
  ) {}

  @postConstruct()
  init(): void {
    this.#subscriptions.push(
      this.oauthManager.onDidChangeTokens(serverUrl => {
        this.pushToken(serverUrl).catch((err: unknown) => {
          console.error(`[SandboxMcpCredentials] failed to update the token of MCP server ${serverUrl}`, err);
        });
      }),
      this.gatewayStateManager.onDidUpdateGateways(gateways => {
        this.syncReachableGateways(gateways).catch((err: unknown) => {
          console.error('[SandboxMcpCredentials] failed to update the MCP tokens of the gateways', err);
        });
      }),
    );
  }

  @preDestroy()
  dispose(): void {
    this.#subscriptions.forEach(subscription => subscription.dispose());
    this.#subscriptions = [];
  }

  /**
   * Creates one provider for each server the host holds a bearer token for
   * (OAuth sign-in or configured Authorization header). The caller sets the marker
   * of each returned credential as bearer token of its server in the agent configuration.
   * Servers without a token get no credential.
   */
  async create(gateway: string, sandboxName: string, servers: McpServer[]): Promise<SandboxMcpCredential[]> {
    if (servers.length === 0) {
      return [];
    }
    // queued with the token updates: one arriving meanwhile then finds the new providers
    return this.serialize(async () => {
      const client = await this.sdkClientManager.getClient(gateway);
      const created: SandboxMcpCredential[] = [];
      try {
        for (const [index, server] of servers.entries()) {
          const token = await this.getToken(server.url);
          const endpoint = this.networkPolicy.parseModelEndpoint(server.url);
          if (!token || !endpoint) {
            continue;
          }
          const provider = `mcp-${sandboxName}-${index}`;
          const envVar = `MCP_TOKEN_${index}`;
          await this.createProvider(client, provider, envVar, token, {
            displayName: `MCP server ${server.url}`,
            endpoints: [this.networkPolicy.buildFullAccessEndpoint(endpoint)],
            config: {
              [SandboxMcpCredentials.PROVIDER_URL_CONFIG_KEY]: server.url,
              [SandboxMcpCredentials.PROVIDER_SANDBOX_CONFIG_KEY]: sandboxName,
            },
          });
          // closed by a delimiter: the marker of index 1 must not be the start of the one of index 10
          created.push({ url: server.url, provider, envVar, marker: `mcp-token-marker-${provider}-end` });
        }
      } catch (err: unknown) {
        await this.remove(gateway, sandboxName);
        throw err;
      }
      return created;
    });
  }

  /** Replaces the markers in the agent configuration files with the placeholders of the running sandbox. */
  async resolve(
    gateway: string,
    sandboxName: string,
    credentials: SandboxMcpCredential[],
    files: string[],
  ): Promise<void> {
    if (credentials.length === 0) {
      return;
    }
    const client = await this.sdkClientManager.getClient(gateway);
    const placeholders = new Map<string, string>();
    for (const credential of credentials) {
      const result = await client.sandbox.exec(sandboxName, ['printenv', credential.envVar], { timeoutSecs: 30 });
      const placeholder = result.stdout.toString().trim();
      if (result.exitCode !== 0 || !placeholder) {
        throw new Error(`sandbox ${sandboxName} has no placeholder for ${credential.envVar}`);
      }
      placeholders.set(credential.marker, placeholder);
    }
    for (const file of files) {
      let content = await readFile(file, 'utf-8');
      for (const [marker, placeholder] of placeholders) {
        content = content.replaceAll(marker, placeholder);
      }
      await writeFile(file, content, 'utf-8');
    }
  }

  /** Deletes the providers and profiles created for a sandbox. Failures are logged: they must not block a deletion. */
  async remove(gateway: string, sandboxName: string): Promise<void> {
    try {
      const client = await this.sdkClientManager.getClient(gateway);
      const providers = await this.listProviders(client);
      for (const provider of providers.filter(
        p => p.config[SandboxMcpCredentials.PROVIDER_SANDBOX_CONFIG_KEY] === sandboxName,
      )) {
        const name = provider.metadata?.name;
        if (!name) {
          continue;
        }
        await client.raw.deleteProvider({ name, workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE });
        await client.raw.deleteProviderProfile({
          id: provider.type,
          allowMissing: true,
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
      }
    } catch (err: unknown) {
      console.error(`[SandboxMcpCredentials] failed to delete the MCP providers of sandbox "${sandboxName}"`, err);
    }
  }

  /** Imports the profile binding a token to the host of its server, then creates its provider. */
  protected async createProvider(
    client: OpenShellClient,
    provider: string,
    envVar: string,
    token: string,
    options: {
      displayName: string;
      endpoints: ReturnType<OpenshellNetworkPolicy['buildFullAccessEndpoint']>[];
      config: Record<string, string>;
    },
  ): Promise<void> {
    const imported = await client.raw.importProviderProfiles({
      profiles: [
        {
          profile: {
            id: provider,
            displayName: options.displayName,
            category: ProviderProfileCategory.OTHER,
            credentials: [
              {
                name: 'token',
                envVars: [envVar],
                required: true,
                authStyle: 'bearer',
                headerName: 'authorization',
                // the placeholder is written in the agent configuration, so it has to survive token
                // updates: the application pushes the new tokens to this credential.
                stablePlaceholder: true,
                refresh: { strategy: ProviderCredentialRefreshStrategy.EXTERNAL },
              },
            ],
            endpoints: options.endpoints,
            binaries: [{ path: '/**' }],
          },
          source: 'remote MCP server',
        },
      ],
      workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
    });
    if (!imported.imported) {
      throw new Error(`cannot import the profile ${provider}: ${imported.diagnostics.map(d => d.message).join(', ')}`);
    }
    try {
      await client.raw.createProvider({
        provider: {
          metadata: { name: provider },
          type: provider,
          credentials: { [envVar]: token },
          config: options.config,
          profileWorkspace: OpenshellWorkspaceDefaults.WORKSPACE,
        },
        workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
      });
    } catch (err: unknown) {
      // a profile without provider is not found by remove(), and would refuse the next import of its id
      try {
        await client.raw.deleteProviderProfile({
          id: provider,
          allowMissing: true,
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
      } catch (cleanupError: unknown) {
        console.error(`[SandboxMcpCredentials] failed to delete the profile ${provider}`, cleanupError);
      }
      throw err;
    }
  }

  /** All the providers of a gateway: the gateway returns them page by page. */
  protected async listProviders(client: OpenShellClient): Promise<Provider[]> {
    const providers: Provider[] = [];
    let pageToken = '';
    do {
      const page = await client.raw.listProviders({
        workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        pageToken,
      });
      providers.push(...page.providers);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return providers;
  }

  /** Runs the tasks one after the other, so that the last token obtained is the last one written. */
  protected async serialize<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.#queue;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#queue = promise;
    try {
      await previous;
      return await task();
    } finally {
      resolve();
    }
  }

  /** Gives the current token of a server to every sandbox using it, on all reachable gateways. */
  protected async pushToken(serverUrl: string): Promise<void> {
    await this.serialize(async () => {
      for (const gateway of this.gatewayStateManager.listGateways()) {
        // a gateway that cannot be reached gets the tokens when it is back
        if (gateway.gatewayState?.reachable) {
          await this.updateProviders(gateway.name, serverUrl);
        }
      }
    });
  }

  /**
   * Gives the current tokens to the gateways that became reachable: they missed the
   * tokens obtained while they were down, or while the application was not running.
   */
  protected async syncReachableGateways(gateways: readonly GatewayInfo[]): Promise<void> {
    const reachable = gateways.filter(gateway => gateway.gatewayState?.reachable).map(gateway => gateway.name);
    const appeared = reachable.filter(name => !this.#reachableGateways.has(name));
    this.#reachableGateways = new Set(reachable);
    await this.serialize(async () => {
      for (const name of appeared) {
        await this.updateProviders(name);
      }
    });
  }

  /** Writes the current tokens in the MCP providers of a gateway: those of one server, or all of them. */
  protected async updateProviders(gateway: string, serverUrl?: string): Promise<void> {
    try {
      const client = await this.sdkClientManager.getClient(gateway);
      const tokens = new Map<string, string | undefined>();
      for (const provider of await this.listProviders(client)) {
        const name = provider.metadata?.name;
        const url = provider.config[SandboxMcpCredentials.PROVIDER_URL_CONFIG_KEY];
        if (!name || !url || (serverUrl !== undefined && url !== serverUrl)) {
          continue;
        }
        if (!tokens.has(url)) {
          tokens.set(url, await this.getToken(url));
        }
        const token = tokens.get(url);
        if (!token) {
          continue;
        }
        await client.raw.updateProvider({
          provider: {
            metadata: { name },
            type: provider.type,
            credentials: Object.fromEntries(Object.keys(provider.credentials).map(key => [key, token])),
          },
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
      }
    } catch (err: unknown) {
      console.error(`[SandboxMcpCredentials] failed to update the MCP tokens on gateway ${gateway}`, err);
    }
  }

  /**
   * Bearer token the host uses for this server: the one of its configured Authorization header,
   * else the one of the OAuth sign-in. A configured header that is not a bearer token gives none:
   * the host sends that header instead of the OAuth token.
   */
  protected async getToken(serverUrl: string): Promise<string | undefined> {
    const servers = await this.mcpManager.listMCPRemoteServers();
    const server = servers.find(s => s.setupType === 'remote' && s.url === serverUrl);
    if (server) {
      const authorization = await this.mcpRegistry.getRemoteAuthorization(server.infos.serverId, server.infos.remoteId);
      if (authorization !== undefined) {
        return /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
      }
    }
    return this.oauthManager.getAccessToken(serverUrl);
  }
}
