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

import { NetworkAccessPreset, ProviderCredentialRefreshStrategy, ProviderProfileCategory } from '@ai-openshell/sdk/raw';
import { inject, injectable, postConstruct, preDestroy } from 'inversify';

import { MCPManager } from '/@/plugin/mcp/mcp-manager.js';
import { MCPOAuthManager } from '/@/plugin/mcp/mcp-oauth-manager.js';
import { MCPRegistry } from '/@/plugin/mcp/mcp-registry.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import type { IDisposable } from '/@api/disposable.js';

// provider configuration keys telling which server and sandbox a provider belongs to
const URL_KEY = 'mcp-url';
const SANDBOX_KEY = 'mcp-sandbox';

interface McpServer {
  url: string;
  headers?: Record<string, string>;
}

export interface SandboxMcpCredential {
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
  #subscription: IDisposable | undefined;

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
    this.#subscription = this.oauthManager.onDidChangeTokens(serverUrl => {
      this.pushToken(serverUrl).catch((err: unknown) => {
        console.error(`[SandboxMcpCredentials] failed to update the token of MCP server ${serverUrl}`, err);
      });
    });
  }

  @preDestroy()
  dispose(): void {
    this.#subscription?.dispose();
  }

  /**
   * Creates one provider for each server the host holds a bearer token for
   * (OAuth sign-in or configured Authorization header) and sets a marker as
   * Authorization header of that server. Servers without a token are left as is.
   */
  async create(gateway: string, sandboxName: string, servers: McpServer[]): Promise<SandboxMcpCredential[]> {
    if (servers.length === 0) {
      return [];
    }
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
        const imported = await client.raw.importProviderProfiles({
          profiles: [
            {
              profile: {
                id: provider,
                displayName: `MCP server ${server.url}`,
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
                // same metadata as the endpoints of the sandbox network policy: the gateway refuses
                // two policies describing one host differently
                endpoints: [
                  { ...endpoint, protocol: 'rest', access: NetworkAccessPreset.FULL, allowEncodedSlash: true },
                ],
                binaries: [{ path: '/**' }],
              },
              source: 'remote MCP server',
            },
          ],
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
        if (!imported.imported) {
          throw new Error(
            `cannot import the profile of MCP server ${server.url}: ${imported.diagnostics.map(d => d.message).join(', ')}`,
          );
        }
        await client.raw.createProvider({
          provider: {
            metadata: { name: provider },
            type: provider,
            credentials: { [envVar]: token },
            config: { [URL_KEY]: server.url, [SANDBOX_KEY]: sandboxName },
            profileWorkspace: OpenshellWorkspaceDefaults.WORKSPACE,
          },
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
        const marker = `mcp-token-marker-${provider}`;
        server.headers = { ...server.headers, Authorization: `Bearer ${marker}` };
        created.push({ provider, envVar, marker });
      }
    } catch (err: unknown) {
      await this.remove(gateway, sandboxName);
      throw err;
    }
    return created;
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
      const { providers } = await client.raw.listProviders({
        workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
      });
      for (const provider of providers.filter(p => p.config[SANDBOX_KEY] === sandboxName)) {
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

  /** Gives the current token of a server to every sandbox using it, on all gateways. */
  protected async pushToken(serverUrl: string): Promise<void> {
    const token = await this.getToken(serverUrl);
    if (!token) {
      return;
    }
    for (const gateway of this.gatewayStateManager.listGateways()) {
      try {
        const client = await this.sdkClientManager.getClient(gateway.name);
        const { providers } = await client.raw.listProviders({
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
        });
        for (const provider of providers.filter(p => p.config[URL_KEY] === serverUrl)) {
          const name = provider.metadata?.name;
          if (!name) {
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
        console.error(
          `[SandboxMcpCredentials] failed to update the token of MCP server ${serverUrl} on gateway ${gateway.name}`,
          err,
        );
      }
    }
  }

  /**
   * Bearer token the host uses for this server: the one of its configured Authorization header,
   * else the one of the OAuth sign-in. Same precedence as the host transport.
   */
  protected async getToken(serverUrl: string): Promise<string | undefined> {
    const servers = await this.mcpManager.listMCPRemoteServers();
    const server = servers.find(s => s.setupType === 'remote' && s.url === serverUrl);
    if (server) {
      const { headers } = await this.mcpRegistry.getCredentials(server.infos.serverId, server.infos.remoteId);
      const configured = /^Bearer\s+(\S+)$/i.exec(headers['Authorization'] ?? headers['Bearer'] ?? '')?.[1];
      if (configured) {
        return configured;
      }
    }
    return this.oauthManager.getAccessToken(serverUrl);
  }
}
