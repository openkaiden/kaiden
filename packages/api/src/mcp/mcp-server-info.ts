import type { components } from '@openkaiden/mcp-registry-types';

export type ValidatedServerDetail = components['schemas']['ServerDetail'] & {
  isValidSchema?: boolean;
};

export type ValidatedServerResponse = components['schemas']['ServerResponse'] & {
  server: ValidatedServerDetail;
};

// Augmented server list with validated servers
export type ValidatedServerList = Omit<components['schemas']['ServerList'], 'servers'> & {
  servers: ValidatedServerResponse[];
};

// our MCP server detail extends the MCP registry server detail with an id being URL of registry + server name encoded
export type MCPServerDetail = ValidatedServerDetail & {
  serverId: string;
};

export interface MCPCommandSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface MCPRemoteServerInfo {
  id: string;
  infos: { internalProviderId: string; serverId: string; remoteId: number };
  name: string;
  description: string;
  url: string;
  setupType?: 'remote' | 'package';
  commandSpec?: MCPCommandSpec;
  tools: Record<string, { description?: string }>;
  isValidSchema?: boolean;
  status?: 'running' | 'registered';
  /**
   * Authorization of a remote server, separate from `status` and from tool availability:
   * `required` when the user has to sign in, `in-progress` while a sign-in is running.
   * Undefined when no sign-in is needed. Never carries credentials.
   */
  authState?: 'required' | 'in-progress';
}
