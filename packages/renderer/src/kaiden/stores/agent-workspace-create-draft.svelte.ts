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

import { get } from 'svelte/store';

import { agentSandboxValidator } from '/@/kaiden/lib/agent-sandboxes/agent-sandbox-validator';
import type { CustomMount } from '/@/kaiden/lib/agent-sandboxes/AgentSandboxCreateStepFileSystem.svelte';
import { hostPresets } from '/@/kaiden/stores/host-presets';
import { mcpRemoteServerInfos } from '/@/kaiden/stores/mcp-remote-servers';
import { projectInfos } from '/@/kaiden/stores/projects';
import { ragEnvironments } from '/@/kaiden/stores/rag-environments';
import { secretVaultInfos } from '/@/kaiden/stores/secret-vault';
import { skillInfos } from '/@/kaiden/stores/skills';
import type { NetworkConfiguration } from '/@api/agent-sandbox-info';
import type { ModelInfo } from '/@api/model-registry-info';
import type { ProjectInfo } from '/@api/project-info';
import type { FilesystemConfiguration, SandboxTemplateInfo } from '/@api/sandbox-template-info';

export const WORKSPACE_REGISTRY_HOSTS = ['registry.npmjs.org', 'pypi.python.org'];

interface WorkspaceCreateDraft {
  currentStepIndex: number;
  /** Identifier of the template. */
  selectedProjectId: string | undefined;
  selectedGateway: string;
  /** Name of the project the sandbox works on. */
  projectName: string | undefined;
  /** Folder of the project, or of the template when it is not the folder of a project. */
  sourcePath: string;
  /** Whether the project and the folder come from the template instead of the user. */
  folderFromTemplate: boolean;
  sessionName: string;
  description: string;
  configExists: boolean;
  configAction: 'merge' | 'replace';
  selectedAgent: string;
  /** Agent to select instead of the default one when the wizard opens. */
  preselectedAgent: string | undefined;
  selectedModel: ModelInfo | undefined;
  selectedFileAccess: string;
  selectedNetwork: string;
  customMounts: CustomMount[];
  hostsByMode: Record<string, string[]>;
  selectedHostPresetIds: string[];
  nameManuallyEdited: boolean;
  descriptionOpen: boolean;
  projectOpen: boolean;
  selectedSkillIds: string[];
  selectedMcpIds: string[];
  selectedSecretIds: string[];
  selectedKnowledgeIds: string[];
  selectedAddonIds: string[];
  customImage: string;
  customImageFieldOpen: boolean;
  /** Whether to save the setup as a start shortcut of the project. Undefined until the user decides. */
  addToStartButton: boolean | undefined;
  initialized: boolean;
}

function createInitialDraft(): WorkspaceCreateDraft {
  return {
    currentStepIndex: 0,
    selectedProjectId: undefined,
    selectedGateway: '',
    projectName: undefined,
    sourcePath: '',
    folderFromTemplate: false,
    sessionName: '',
    description: '',
    configExists: false,
    configAction: 'merge',
    selectedAgent: 'opencode',
    preselectedAgent: undefined,
    selectedModel: undefined,
    selectedFileAccess: 'workspace',
    selectedNetwork: 'registries',
    customMounts: [{ host: '', target: '', ro: false }],
    hostsByMode: {
      registries: [...WORKSPACE_REGISTRY_HOSTS],
      blocked: [''],
    },
    selectedHostPresetIds: [],
    nameManuallyEdited: false,
    descriptionOpen: false,
    projectOpen: false,
    selectedSkillIds: [],
    selectedMcpIds: [],
    selectedSecretIds: [],
    selectedKnowledgeIds: [],
    selectedAddonIds: [],
    customImage: '',
    customImageFieldOpen: false,
    addToStartButton: undefined,
    initialized: false,
  };
}

export const wizard = $state<{ draft: WorkspaceCreateDraft }>({ draft: createInitialDraft() });

export function resetDraft(): void {
  wizard.draft = createInitialDraft();
  wizard.draft.selectedSkillIds = get(skillInfos)
    .filter(s => s.enabled)
    .map(s => s.name);
  wizard.draft.selectedMcpIds = get(mcpRemoteServerInfos).map(m => m.id);
  wizard.draft.selectedKnowledgeIds = get(ragEnvironments)
    .filter(r => r.mcpServer)
    .map(r => r.name);
}

export function selectProject(project: ProjectInfo | undefined): void {
  wizard.draft.projectName = project?.name;
  wizard.draft.sourcePath = project?.path ?? '';
  wizard.draft.folderFromTemplate = false;
  // the suggested name was the one of the previous project
  if (!project && !wizard.draft.nameManuallyEdited) {
    wizard.draft.sessionName = '';
  }
}

/** Starts a new sandbox for the project, before opening the wizard. */
export function initializeDraftForProject(project: ProjectInfo): void {
  resetDraft();
  selectProject(project);
}

function applyFolderFromTemplate(folder: string): void {
  // the project selected by the user wins
  if (wizard.draft.projectName && !wizard.draft.folderFromTemplate) return;
  wizard.draft.projectName = get(projectInfos).find(project => project.path === folder)?.name;
  wizard.draft.sourcePath = folder;
  wizard.draft.folderFromTemplate = true;
}

function applyFilesystemFromProject(fs: FilesystemConfiguration): void {
  const hasMounts = fs.mounts.length > 0;
  if (!hasMounts) {
    wizard.draft.selectedFileAccess = 'workspace';
    wizard.draft.customMounts = [{ host: '', target: '', ro: false }];
    return;
  }
  wizard.draft.selectedFileAccess = 'custom';
  wizard.draft.customMounts = fs.mounts.map(m => ({ host: m.host, target: m.target, ro: m.ro ?? false }));
}

function isRegistryPreset(hosts: string[]): boolean {
  return hosts.length === WORKSPACE_REGISTRY_HOSTS.length && hosts.every((h, i) => h === WORKSPACE_REGISTRY_HOSTS[i]);
}

function applyNetworkFromProject(net: NetworkConfiguration | undefined): void {
  if (!net) return;
  // mode: allow is no longer offered in the UI; fall back to the recommended preset.
  if (net.mode === 'allow') {
    wizard.draft.selectedNetwork = 'registries';
    wizard.draft.hostsByMode = {
      ...wizard.draft.hostsByMode,
      registries: [...WORKSPACE_REGISTRY_HOSTS],
    };
    return;
  }
  const hosts = net.hosts ?? [];
  if (hosts.length > 0 && isRegistryPreset(hosts)) {
    wizard.draft.selectedNetwork = 'registries';
    wizard.draft.hostsByMode = { ...wizard.draft.hostsByMode, registries: [...hosts] };
  } else if (hosts.length > 0) {
    wizard.draft.selectedNetwork = 'blocked';
    wizard.draft.hostsByMode = { ...wizard.draft.hostsByMode, blocked: [...hosts] };
  } else {
    wizard.draft.selectedNetwork = 'blocked';
    wizard.draft.hostsByMode = { ...wizard.draft.hostsByMode, blocked: [''] };
  }
}

export function applyProjectToDraft(project: SandboxTemplateInfo): void {
  wizard.draft.selectedProjectId = project.id;
  applyFolderFromTemplate(project.folder);
  wizard.draft.sessionName = agentSandboxValidator.sanitizeDns1123Label(project.name);
  wizard.draft.nameManuallyEdited = true;
  wizard.draft.selectedSkillIds = [...project.skills];
  wizard.draft.selectedMcpIds = [...project.mcpServers];
  wizard.draft.selectedSecretIds = [...project.secrets];
  wizard.draft.selectedKnowledgeIds = [...project.knowledges];
  wizard.draft.selectedHostPresetIds = [];
  applyFilesystemFromProject(project.filesystem);
  applyNetworkFromProject(project.network);
}

/** Opens the project in the wizard with fresh sandbox details while preserving runtime choices. */
export function initializeDraftFromProject(project: SandboxTemplateInfo): void {
  selectProject(undefined);
  applyProjectToDraft(project);
  wizard.draft.description = '';
  wizard.draft.configAction = 'merge';
  wizard.draft.currentStepIndex = 0;
  wizard.draft.projectOpen = true;
}

/** Prepares the wizard to save a start shortcut, before opening it. */
export function initializeDraftForStartShortcut(
  project: ProjectInfo,
  template: SandboxTemplateInfo,
  agent: string | undefined,
): void {
  initializeDraftForProject(project);
  applyProjectToDraft(template);
  wizard.draft.projectOpen = true;
  wizard.draft.preselectedAgent = agent;
  wizard.draft.addToStartButton = true;
}

let prevSkills: Set<string> | undefined;
skillInfos.subscribe(skills => {
  const available = new Set(skills.filter(s => s.enabled).map(s => s.name));
  const added = prevSkills ? [...available].filter(id => !prevSkills!.has(id)) : [...available];
  wizard.draft.selectedSkillIds = [...wizard.draft.selectedSkillIds.filter(id => available.has(id)), ...added];
  prevSkills = available;
});

let prevMcp: Set<string> | undefined;
mcpRemoteServerInfos.subscribe(servers => {
  const available = new Set(servers.map(m => m.id));
  const added = prevMcp ? [...available].filter(id => !prevMcp!.has(id)) : [...available];
  wizard.draft.selectedMcpIds = [...wizard.draft.selectedMcpIds.filter(id => available.has(id)), ...added];
  prevMcp = available;
});

secretVaultInfos.subscribe(secrets => {
  const available = new Set(secrets.map(s => s.id));
  wizard.draft.selectedSecretIds = wizard.draft.selectedSecretIds.filter(id => available.has(id));
});

// presets open the sandbox network, so a newly registered one is never selected automatically
hostPresets.subscribe(presets => {
  const available = new Set(presets.map(p => p.id));
  wizard.draft.selectedHostPresetIds = wizard.draft.selectedHostPresetIds.filter(id => available.has(id));
});

projectInfos.subscribe(projects => {
  if (!wizard.draft.projectName) return;
  const project = projects.find(p => p.name === wizard.draft.projectName);
  if (project) {
    wizard.draft.sourcePath = project.path;
  } else {
    selectProject(undefined);
  }
});

let prevKnowledge: Set<string> | undefined;
ragEnvironments.subscribe(envs => {
  const available = new Set(envs.filter(r => r.mcpServer).map(r => r.name));
  const added = prevKnowledge ? [...available].filter(id => !prevKnowledge!.has(id)) : [...available];
  wizard.draft.selectedKnowledgeIds = [...wizard.draft.selectedKnowledgeIds.filter(id => available.has(id)), ...added];
  prevKnowledge = available;
});

// re-running guided setup can change the default agent/model; invalidate so a live draft picks up the new defaults on next mount
window.events?.receive('onboarding:restart', () => {
  wizard.draft.initialized = false;
});
