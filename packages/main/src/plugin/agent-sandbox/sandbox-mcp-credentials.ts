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

import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

import type { OpenShellClient } from '@ai-openshell/sdk';
import {
  type NetworkEndpoint,
  type Provider,
  ProviderCredentialRefreshStrategy,
  ProviderProfileCategory,
} from '@ai-openshell/sdk/raw';
import { inject, injectable, postConstruct, preDestroy } from 'inversify';

import { MCPManager } from '/@/plugin/mcp/mcp-manager.js';
import { MCPOAuthManager } from '/@/plugin/mcp/mcp-oauth-manager.js';
import { MCPRegistry } from '/@/plugin/mcp/mcp-registry.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import { SafeStorageRegistry } from '/@/plugin/safe-storage/safe-storage-registry.js';
import type { AgentSandboxMcpRemoteServer } from '/@api/agent-sandbox-info.js';
import type { IDisposable } from '/@api/disposable.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';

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
  // followed by the id the gateway gave to a provider created here; the value is the URL of its server.
  // Nothing on the gateway, like the label of the sandbox, is a proof of that: any of its users can write it.
  private static readonly OWNED_PROVIDER_STORAGE_PREFIX = 'mcp:sandbox-provider:';

  #subscriptions: IDisposable[] = [];
  // gateways holding the current tokens: the other reachable ones get them at the next poll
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
    @inject(SafeStorageRegistry)
    private readonly safeStorageRegistry: SafeStorageRegistry,
  ) {}

  @postConstruct()
  init(): void {
    const syncGateways = (gateways: readonly GatewayInfo[]): void => {
      this.syncReachableGateways(gateways).catch((err: unknown) => {
        console.error('[SandboxMcpCredentials] failed to update the MCP tokens of the gateways', err);
      });
    };
    this.#subscriptions.push(
      this.oauthManager.onDidChangeTokens(serverUrl => {
        this.pushToken(serverUrl).catch((err: unknown) => {
          console.error(`[SandboxMcpCredentials] failed to update the token of MCP server ${serverUrl}`, err);
        });
      }),
      this.gatewayStateManager.onDidUpdateGateways(syncGateways),
      // fires even when no gateway changed: tries again the updates that failed
      this.gatewayStateManager.onDidPoll(syncGateways),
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
   * Servers without a token, or that the network policy would not allow (local or wildcard host), get no credential.
   */
  async create(
    gateway: string,
    sandboxName: string,
    servers: AgentSandboxMcpRemoteServer[],
  ): Promise<SandboxMcpCredential[]> {
    if (servers.length === 0) {
      return [];
    }
    // queued with the token updates: one arriving meanwhile then finds the new providers
    return this.serialize(async () => {
      const client = await this.sdkClientManager.getClient(gateway);
      const created: SandboxMcpCredential[] = [];
      try {
        for (const [index, server] of servers.entries()) {
          const endpoint = this.networkPolicy.getMcpServerEndpoint(server);
          if (!endpoint) {
            continue;
          }
          const token = await this.getToken(server.url);
          if (!token) {
            continue;
          }
          const provider = `${sandboxName}-${randomUUID()}`;
          const envVar = `MCP_TOKEN_${index}`;
          await this.createProvider(client, provider, envVar, token, {
            url: server.url,
            displayName: `MCP server ${server.url}`,
            endpoints: [this.networkPolicy.buildFullAccessEndpoint(endpoint)],
          });
          created.push({ url: server.url, provider, envVar, marker: `mcp-token-marker-${provider}` });
        }
      } catch (err: unknown) {
        await this.remove(
          gateway,
          created.map(credential => credential.provider),
        );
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

  /**
   * Deletes the providers of a sandbox, given by its label, and their profiles. Those not created here are
   * kept. Failures are logged: they must not block a deletion.
   */
  async remove(gateway: string, providerNames: string[]): Promise<void> {
    if (providerNames.length === 0) {
      return;
    }
    try {
      const client = await this.sdkClientManager.getClient(gateway);
      const providers = await this.listProviders(client);
      for (const { metadata } of providers) {
        const { id, name } = metadata ?? {};
        if (!name || !providerNames.includes(name)) {
          continue;
        }
        try {
          if (!id || (await this.getOwnedUrl(id)) === undefined) {
            console.warn(
              `[SandboxMcpCredentials] the MCP provider "${name}" is kept on gateway ${gateway}: it was not created here`,
            );
            continue;
          }
          await client.raw.deleteProvider({ name, workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE });
          await this.safeStorageRegistry.getCoreStorage().delete(this.getStorageKey(id));
          await client.raw.deleteProviderProfile({
            // created with the name of its provider: the type could have been changed to the profile of another one
            id: name,
            allowMissing: true,
            workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
          });
        } catch (err: unknown) {
          // the other providers still have to be deleted
          console.error(`[SandboxMcpCredentials] failed to delete the MCP provider "${name}"`, err);
        }
      }
    } catch (err: unknown) {
      console.error(`[SandboxMcpCredentials] failed to delete the MCP providers ${providerNames.join(', ')}`, err);
    }
  }

  /** Key of the record telling that the provider with this id was created here. */
  protected getStorageKey(providerId: string): string {
    return `${SandboxMcpCredentials.OWNED_PROVIDER_STORAGE_PREFIX}${providerId}`;
  }

  /** URL of the server a provider was created for, or undefined if it was not created here. */
  protected async getOwnedUrl(providerId: string): Promise<string | undefined> {
    return this.safeStorageRegistry.getCoreStorage().get(this.getStorageKey(providerId));
  }

  /**
   * Imports the profile binding a token to the host of its server, then creates its provider and records
   * it as created here. Leaves nothing on the gateway when it fails: remove() only finds recorded providers.
   */
  protected async createProvider(
    client: OpenShellClient,
    provider: string,
    envVar: string,
    token: string,
    options: {
      url: string;
      displayName: string;
      endpoints: ReturnType<OpenshellNetworkPolicy['buildFullAccessEndpoint']>[];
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
    let created = false;
    try {
      const response = await client.raw.createProvider({
        provider: {
          metadata: { name: provider },
          type: provider,
          credentials: { [envVar]: token },
          profileWorkspace: OpenshellWorkspaceDefaults.WORKSPACE,
        },
        workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
      });
      created = true;
      const id = response.provider?.metadata?.id;
      if (!id) {
        // it could not be recognized later, so it would never get the new tokens
        throw new Error(`the gateway gave no id to the provider ${provider}`);
      }
      await this.safeStorageRegistry.getCoreStorage().store(this.getStorageKey(id), options.url);
    } catch (err: unknown) {
      // a profile left behind would refuse the next import of its id
      try {
        // when the creation was refused, a provider with this name is not the one of this sandbox
        if (created) {
          await client.raw.deleteProvider({
            name: provider,
            workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
          });
        }
        await client.raw.deleteProviderProfile({
          id: provider,
          allowMissing: true,
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
      } catch (cleanupError: unknown) {
        console.error(`[SandboxMcpCredentials] failed to delete the provider or profile ${provider}`, cleanupError);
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

  /** Gives the current token of a server to every sandbox created here that uses it, on all reachable gateways. */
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
   * A gateway whose update failed is handled as if it had just become reachable.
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

  /**
   * Writes the current tokens in the MCP providers of a gateway that were created here: those of one
   * server, or all of them. After a failure, the gateway is updated again at the next poll.
   */
  protected async updateProviders(gateway: string, serverUrl?: string): Promise<void> {
    try {
      const client = await this.sdkClientManager.getClient(gateway);
      // one lookup per server: it may have to refresh the token
      const tokens = new Map<string, string | undefined>();
      for (const provider of await this.listProviders(client)) {
        try {
          await this.updateProvider(client, gateway, provider, tokens, serverUrl);
        } catch (err: unknown) {
          // the other providers still have to be updated
          this.#reachableGateways.delete(gateway);
          console.error(
            `[SandboxMcpCredentials] failed to update the MCP provider "${provider.metadata?.name}" on gateway ${gateway}`,
            err,
          );
        }
      }
    } catch (err: unknown) {
      this.#reachableGateways.delete(gateway);
      console.error(`[SandboxMcpCredentials] failed to update the MCP tokens on gateway ${gateway}`, err);
    }
  }

  /**
   * Writes the current token of its server in a provider, if it was created here, for the given server
   * if any, and is still bound to it.
   */
  protected async updateProvider(
    client: OpenShellClient,
    gateway: string,
    provider: Provider,
    tokens: Map<string, string | undefined>,
    serverUrl?: string,
  ): Promise<void> {
    const { id, name } = provider.metadata ?? {};
    if (!id || !name) {
      return;
    }
    const url = await this.getOwnedUrl(id);
    // without url: a model secret, or the provider of another user of the gateway
    if (!url || (serverUrl !== undefined && url !== serverUrl)) {
      return;
    }
    if (!tokens.has(url)) {
      tokens.set(url, await this.getToken(url));
    }
    const token = tokens.get(url);
    if (!token) {
      return;
    }
    const { profile } = await client.raw.getProviderProfile({
      id: provider.type,
      workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
    });
    if (!this.isBoundToServer(profile?.endpoints ?? [], { name, url })) {
      console.error(
        `[SandboxMcpCredentials] no token given to the provider "${name}" on gateway ${gateway}: it is not bound to ${url} anymore`,
      );
      return;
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

  /** Whether the endpoints of a profile are only the one a token of this server was bound to at creation. */
  protected isBoundToServer(endpoints: NetworkEndpoint[], server: AgentSandboxMcpRemoteServer): boolean {
    const expected = this.networkPolicy.getMcpServerEndpoint(server);
    const [endpoint, ...others] = endpoints;
    if (!expected || !endpoint || others.length > 0) {
      return false;
    }
    // the gateway may return a single port in either field, and ports takes precedence
    const [port, ...otherPorts] = endpoint.ports.length > 0 ? endpoint.ports : [endpoint.port];
    return (
      endpoint.host.toLowerCase() === expected.host.toLowerCase() && port === expected.port && otherPorts.length === 0
    );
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
