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

import { isIPv6 } from 'node:net';
import { isAbsolute, matchesGlob } from 'node:path';

import {
  NetworkAccessPreset,
  type NetworkEndpoint,
  NetworkEndpointSchema,
  SandboxPolicySchema,
} from '@ai-openshell/sdk/raw';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { injectable } from 'inversify';

import type { AgentSandboxMcpRemoteServer, NetworkConfiguration } from '/@api/agent-sandbox-info.js';

export type OpenshellPolicy = MessageInitShape<typeof SandboxPolicySchema>;

// ── Policy endpoint builder ───────────────────────────────────────

const NETWORK_RULE_NAME = 'kdn-network';
const MODEL_RULE_NAME = 'kdn-model';
const MCP_RULE_NAME = 'kdn-mcp';

export const OPENSHELL_CONTAINER_HOST = 'host.openshell.internal';

const LOCALHOST_ALIASES = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'];

// ── Model endpoint policy ─────────────────────────────────────────

export interface ModelEndpoint {
  host: string;
  port: number;
}

export interface McpPolicyOptions {
  /** remote MCP servers selected by the user */
  servers: AgentSandboxMcpRemoteServer[];
  /** command of the agent, the only binary allowed to reach the servers */
  agentCommand: string;
}

export interface NetworkDestination {
  host: string;
  port?: number;
}

@injectable()
export class OpenshellNetworkPolicy {
  /**
   * strip down arguments from command to match only binary to network policy binaries field
   *
   * @param command the command line to consider
   */
  extractBinaryFromCommand(command: string): string {
    return command.trim().split(/\s+/)[0] ?? '';
  }

  /**
   * Network policy binary pattern matching the binary of the agent command
   *
   * @param command the agent command line
   */
  getAgentBinaryPattern(command: string): string {
    const binary = this.extractBinaryFromCommand(command);
    return isAbsolute(binary) ? binary : `/**/${binary}`;
  }

  endpointMatchesHost(existingHost: string, targetHost: string): boolean {
    const pattern = existingHost.toLowerCase();
    const host = targetHost.toLowerCase();
    if (!pattern.includes('*')) {
      return pattern === host;
    }
    // OpenShell host globs use '.' as separator: '*' = one label, '**' = any labels.
    const regex = pattern
      .split('**')
      .map(part =>
        part
          .split('*')
          .map(s => s.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('[^.]*'),
      )
      .join('.*');
    return new RegExp(`^${regex}$`).test(host);
  }

  isEndpointCovered(endpoints: readonly NetworkEndpoint[], target: ModelEndpoint): boolean {
    return endpoints.some(ep => this.endpointMatchesHost(ep.host, target.host) && ep.port === target.port);
  }

  /**
   * Check if agent command is allowed regarding the network policy binaries field
   */
  isAgentCommandAllowed(agentBinary: string, binaries: string[]): boolean {
    return binaries.some(b => {
      if (!b.includes('*')) {
        return b === agentBinary;
      }
      return matchesGlob(agentBinary, b);
    });
  }

  /**
   * Parses a network destination stored as either `host` or `host:port`.
   * IPv6 destinations are not supported by this workspace configuration.
   */
  parseNetworkDestination(destination: string): NetworkDestination | undefined {
    const value = destination.trim();
    if (!value || value.endsWith(':')) return undefined;

    let parsed: URL;
    try {
      // A non-special scheme preserves explicit default ports such as 80 and 443.
      parsed = new URL(`kdn://${value}`);
    } catch {
      return undefined;
    }

    if (parsed.username || parsed.password || parsed.pathname || parsed.search || parsed.hash) return undefined;

    const host = parsed.hostname;
    const unbracketedHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (!host || isIPv6(unbracketedHost)) return undefined;

    if (!parsed.port) return { host };

    const port = Number(parsed.port);
    return port > 0 ? { host, port } : undefined;
  }

  /**
   * Whether the hostname (as given by a URL) designates the local machine.
   */
  isLocalhostHost(hostname: string): boolean {
    return LOCALHOST_ALIASES.includes(hostname.toLowerCase());
  }

  /**
   * Rewrites localhost URLs to {@link OPENSHELL_CONTAINER_HOST} so the
   * sandbox can reach host-local model servers (e.g. Ollama).
   */
  rewriteLocalhostUrl(rawUrl: string): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return rawUrl;
    }

    if (!this.isLocalhostHost(parsed.hostname)) {
      return rawUrl;
    }

    parsed.hostname = OPENSHELL_CONTAINER_HOST;
    return parsed.toString();
  }

  /**
   * Extracts host and port from an inference endpoint URL. Localhost
   * aliases are rewritten to {@link OPENSHELL_CONTAINER_HOST}.
   */
  parseModelEndpoint(endpoint: string): ModelEndpoint | undefined {
    const rewritten = this.rewriteLocalhostUrl(endpoint);
    let parsed: URL;
    try {
      parsed = new URL(rewritten);
    } catch {
      return undefined;
    }

    if (!parsed.hostname) {
      return undefined;
    }

    let port: number;
    if (parsed.port) {
      port = Number(parsed.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return undefined;
      }
    } else {
      if (parsed.protocol === 'https:') {
        port = 443;
      } else if (parsed.protocol === 'http:') {
        port = 80;
      } else {
        return undefined;
      }
    }

    return { host: parsed.hostname, port };
  }

  /**
   * Endpoint to allow for a remote MCP server, or undefined if it cannot or need not be allowed.
   * The credential of the server is bound to it too: a token must not reach another host.
   */
  getMcpServerEndpoint(server: AgentSandboxMcpRemoteServer): ModelEndpoint | undefined {
    // unlike the model endpoint, the url of a local MCP server is not rewritten to OPENSHELL_CONTAINER_HOST,
    // so allowing it would not make it reachable from the sandbox
    const url = URL.parse(server.url);
    if (url && this.isLocalhostHost(url.hostname)) {
      return undefined;
    }
    // only http(s) urls, and no wildcard: the policy would read it as a host glob
    const endpoint =
      url && ['http:', 'https:'].includes(url.protocol) && !url.hostname.includes('*')
        ? this.parseModelEndpoint(server.url)
        : undefined;
    if (!endpoint) {
      console.warn(`cannot allow MCP server '${server.name}' in the sandbox network policy: invalid url`);
    }
    return endpoint;
  }

  /**
   * Endpoint giving full HTTP access to a host. Every policy naming that host has to describe it
   * the same way, or the gateway refuses them: build it here.
   */
  buildFullAccessEndpoint(endpoint: ModelEndpoint): NetworkEndpoint {
    return create(NetworkEndpointSchema, {
      host: endpoint.host,
      port: endpoint.port,
      protocol: 'rest',
      access: NetworkAccessPreset.FULL,
      allowEncodedSlash: true,
    });
  }

  buildPolicyObject(
    network?: NetworkConfiguration,
    modelEndpoint?: string,
    mcp?: McpPolicyOptions,
  ): OpenshellPolicy | undefined {
    const networkPolicies: NonNullable<OpenshellPolicy['networkPolicies']> = {};

    if (network && network.mode !== 'allow' && network.hosts?.length) {
      const endpoints: NetworkEndpoint[] = network.hosts.flatMap(destination => {
        const parsed = this.parseNetworkDestination(destination);
        if (!parsed) return [];

        const ports = parsed.port === undefined ? [443, 80] : [parsed.port];
        return ports.map(port => this.buildFullAccessEndpoint({ host: parsed.host, port }));
      });
      if (endpoints.length > 0) {
        networkPolicies[NETWORK_RULE_NAME] = {
          endpoints,
          binaries: [{ path: '/**' }],
        };
      }
    }

    if (modelEndpoint) {
      const parsed = this.parseModelEndpoint(modelEndpoint);
      if (parsed) {
        networkPolicies[MODEL_RULE_NAME] = {
          endpoints: [{ host: parsed.host, port: parsed.port }],
          binaries: [{ path: '/**' }],
        };
      }
    }

    // a selected remote MCP server has to be reachable by the agent, even with Deny All
    if (network?.mode === 'deny' && mcp) {
      const endpoints = mcp.servers.flatMap(server => {
        const endpoint = this.getMcpServerEndpoint(server);
        return endpoint ? [this.buildFullAccessEndpoint(endpoint)] : [];
      });
      if (endpoints.length > 0) {
        networkPolicies[MCP_RULE_NAME] = {
          endpoints,
          binaries: [{ path: this.getAgentBinaryPattern(mcp.agentCommand) }],
        };
      }
    }

    if (Object.keys(networkPolicies).length === 0) {
      return undefined;
    }

    return create(SandboxPolicySchema, { version: 1, networkPolicies });
  }
}
