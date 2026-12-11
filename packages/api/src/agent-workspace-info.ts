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

import type { components as configComponents } from '@openkaiden/workspace-configuration';

/**
 * Minimal workspace summary.
 * Previously mapped to the full `Workspace` schema from `@openkaiden/kdn-api`,
 * but actual usage is exclusively `Pick<AgentWorkspaceSummary, 'name'>`.
 */
export interface AgentWorkspaceSummary {
  name: string;
}

/**
 * Returned by mutating workspace commands (e.g. remove, init) to confirm
 * which workspace was affected.
 */
export interface AgentWorkspaceId {
  id: string;
}

/**
 * The schema for a workspace's YAML configuration file
 * Matches the contract in @openkaiden/workspace-configuration.
 */
export type AgentWorkspaceConfiguration = configComponents['schemas']['WorkspaceConfiguration'];

/**
 * The schema for a workspace's network configuration
 * Matches the contract in @openkaiden/workspace-configuration.
 */
export type NetworkConfiguration = configComponents['schemas']['NetworkConfiguration'];

export type AgentWorkspaceMcpRemoteServer = configComponents['schemas']['McpServer'];

export type AgentWorkspaceMcpCommandServer = configComponents['schemas']['McpCommand'];

export type AgentWorkspaceMcpConfig = configComponents['schemas']['McpConfiguration'];

export type AgentWorkspaceMount = configComponents['schemas']['Mount'];

/** Maximum sandbox name length for OpenShell. */
export const SANDBOX_NAME_MAX_LENGTH = 19;

/**
 * Options for creating (initializing) a new workspace via `kdn init`.
 */
export interface AgentWorkspaceCreateOptions {
  sourcePath?: string;
  agent: string;
  image?: string;
  model: string;
  gateway: string;
  name?: string;
  description?: string;
  project?: string;
  skills?: string[];
  network?: NetworkConfiguration;
  secrets?: string[];
  mcp?: AgentWorkspaceMcpConfig;
  workspaceConfiguration?: AgentWorkspaceConfiguration;
  mounts?: AgentWorkspaceMount[];
  replaceConfig?: boolean;
  /**
   * OCI images of the addons to add to the workspace, each a valid OCI image reference. The agent addon images are always included.
   * The merged list is stored in the `ADDON_IMAGES_LABEL` sandbox label.
   * Defaults to no extra addon images.
   */
  addonImages?: string[];
  /**
   * Ids of the registered host presets whose hosts are added to the workspace network configuration.
   * Has no effect on a workspace whose network mode is `allow`, which is not limited to a list of hosts.
   * Defaults to no host preset.
   */
  hostPresets?: string[];
}
