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
 * Minimal sandbox summary.
 * Previously mapped to the full `Workspace` schema from `@openkaiden/kdn-api`,
 * but actual usage is exclusively `Pick<AgentSandboxSummary, 'name'>`.
 */
export interface AgentSandboxSummary {
  name: string;
}

/**
 * Returned by mutating sandbox commands (e.g. remove, init) to confirm
 * which sandbox was affected.
 */
export interface AgentSandboxId {
  id: string;
}

/**
 * The schema for a sandbox's YAML configuration file
 * Matches the contract in @openkaiden/workspace-configuration.
 */
export type AgentSandboxConfiguration = configComponents['schemas']['WorkspaceConfiguration'];

/**
 * The schema for a sandbox's network configuration
 * Matches the contract in @openkaiden/workspace-configuration.
 */
export type NetworkConfiguration = configComponents['schemas']['NetworkConfiguration'];

export type AgentSandboxMcpRemoteServer = configComponents['schemas']['McpServer'];

export type AgentSandboxMcpCommandServer = configComponents['schemas']['McpCommand'];

export type AgentSandboxMcpConfig = configComponents['schemas']['McpConfiguration'];

export type AgentSandboxMount = configComponents['schemas']['Mount'];

/** Maximum sandbox name length for OpenShell. */
export const SANDBOX_NAME_MAX_LENGTH = 19;

/**
 * Options for creating (initializing) a new sandbox via `kdn init`.
 */
export interface AgentSandboxCreateOptions {
  sourcePath?: string;
  /**
   * Name of an existing project. Its folder is used instead of `sourcePath`.
   * Defaults to no project.
   */
  project?: string;
  agent: string;
  image?: string;
  model: string;
  gateway: string;
  name?: string;
  description?: string;
  template?: string;
  skills?: string[];
  network?: NetworkConfiguration;
  secrets?: string[];
  mcp?: AgentSandboxMcpConfig;
  sandboxConfiguration?: AgentSandboxConfiguration;
  mounts?: AgentSandboxMount[];
  replaceConfig?: boolean;
  /**
   * OCI images of the addons to add to the sandbox, each a valid OCI image reference. The agent addon images are always included.
   * The merged list is stored in the `ADDON_IMAGES_LABEL` sandbox label.
   * Defaults to no extra addon images.
   */
  addonImages?: string[];
  /**
   * Ids of the registered host presets whose hosts are added to the sandbox network configuration.
   * Has no effect on a sandbox whose network mode is `allow`, which is not limited to a list of hosts.
   * Defaults to no host preset.
   */
  hostPresets?: string[];
}
