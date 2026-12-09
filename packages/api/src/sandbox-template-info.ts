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

import type { AgentSandboxMount, NetworkConfiguration } from './agent-sandbox-info.js';

export interface FilesystemConfiguration {
  mode: string;
  mounts: AgentSandboxMount[];
}

export interface SandboxTemplateInfo {
  id: string;
  name: string;
  description?: string;
  folder: string;
  skills: string[];
  mcpServers: string[];
  knowledges: string[];
  secrets: string[];
  filesystem: FilesystemConfiguration;
  network: NetworkConfiguration;
}

export type SandboxTemplateCreateOptions = Omit<SandboxTemplateInfo, 'id'>;

export type SandboxTemplateUpdateOptions = Partial<Omit<SandboxTemplateInfo, 'id'>>;

export interface SandboxTemplateAnalysis {
  name: string;
  description?: string;
  folder: string;
  gitRepository?: string;
  gitBranch?: string;
}
