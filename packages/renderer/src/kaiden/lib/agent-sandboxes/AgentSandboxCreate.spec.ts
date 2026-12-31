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

import '@testing-library/jest-dom/vitest';

import type { Addon, HostPreset } from '@openkaiden/api';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { writable } from 'svelte/store';
import { toast } from 'svelte-sonner';
import { assert, beforeEach, describe, expect, test, vi } from 'vitest';

import * as addonsStore from '/@/kaiden/stores/addons';
import {
  initializeDraftForProject,
  initializeDraftForStartShortcut,
  initializeDraftFromProject,
  resetDraft,
  wizard,
} from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import * as agentsStore from '/@/kaiden/stores/agents';
import * as hostPresetsStore from '/@/kaiden/stores/host-presets';
import * as mcpStore from '/@/kaiden/stores/mcp-remote-servers';
import * as modelCatalogStore from '/@/kaiden/stores/model-catalog';
import * as modelsStore from '/@/kaiden/stores/models';
import * as openshellGatewaysStore from '/@/kaiden/stores/openshell-gateways';
import * as openshellSandboxesStore from '/@/kaiden/stores/openshell-sandboxes';
import { projectInfos } from '/@/kaiden/stores/projects';
import * as ragStore from '/@/kaiden/stores/rag-environments';
import * as sandboxTemplatesStore from '/@/kaiden/stores/sandbox-templates';
import * as secretVaultStore from '/@/kaiden/stores/secret-vault';
import * as skillsStore from '/@/kaiden/stores/skills';
import { handleNavigation } from '/@/navigation';
import * as providerStore from '/@/stores/providers';
import type { AgentInfo } from '/@api/agent-info';
import type { MCPRemoteServerInfo } from '/@api/mcp/mcp-server-info';
import type { CatalogModelInfo } from '/@api/model-registry-info';
import { MIN_GATEWAY_VERSION, type SandboxInfo } from '/@api/openshell-gateway-info';
import type { ProjectInfo, ProjectStartShortcut } from '/@api/project-info';
import type { ProviderInfo } from '/@api/provider-info';
import type { RagEnvironment } from '/@api/rag/rag-environment';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';
import type { SecretVaultInfo } from '/@api/secret-vault/secret-vault-info';
import type { SkillInfo } from '/@api/skill/skill-info';

import AgentSandboxCreate from './AgentSandboxCreate.svelte';

vi.mock(import('svelte-sonner'));
vi.mock(import('/@/navigation'));
vi.mock(import('/@/kaiden/stores/addons'));
vi.mock(import('/@/kaiden/stores/agents'));
vi.mock(import('/@/kaiden/stores/host-presets'));
vi.mock(import('/@/kaiden/stores/skills'));
vi.mock(import('/@/kaiden/stores/mcp-remote-servers'));
vi.mock(import('/@/kaiden/stores/secret-vault'));
vi.mock(import('/@/stores/providers'));
vi.mock(import('/@/kaiden/stores/rag-environments'));
vi.mock(import('/@/kaiden/stores/model-catalog'));
vi.mock(import('/@/kaiden/stores/models'));
vi.mock(import('/@/kaiden/stores/openshell-gateways'));
vi.mock(import('/@/kaiden/stores/openshell-sandboxes'));
vi.mock(import('/@/kaiden/stores/sandbox-templates'));

function buildCatalogModels(providers: ProviderInfo[]): CatalogModelInfo[] {
  const result: CatalogModelInfo[] = [];
  for (const provider of providers) {
    for (const connection of provider.inferenceConnections ?? []) {
      for (const model of connection.models) {
        result.push({
          providerId: provider.id,
          providerName: provider.name,
          connectionId: connection.id,
          connectionName: connection.name,
          type: connection.type,
          llmMetadata: connection.llmMetadata,
          endpoint: connection.endpoint,
          label: model.label,
          connectionStatus: connection.status,
        } as CatalogModelInfo);
      }
    }
  }
  return result;
}

function setProviders(providers: ProviderInfo[]): void {
  vi.mocked(providerStore).providerInfos = writable<ProviderInfo[]>(providers);
  vi.mocked(modelsStore).catalogModels = writable<CatalogModelInfo[]>(buildCatalogModels(providers));
}

const mockAnthropicProvider: ProviderInfo = {
  id: 'claude',
  name: 'Anthropic',
  internalId: 'claude-internal',
  status: 'started',
  inferenceConnections: [
    {
      id: 'conn-0',
      name: 'Anthropic Cloud',
      type: 'cloud',
      status: 'started',
      llmMetadata: { name: 'anthropic' },
      models: [{ label: 'claude-sonnet-4' }, { label: 'claude-opus-4' }],
    },
  ],
  inferenceProviderConnectionCreation: false,
} as unknown as ProviderInfo;

const mockOllamaProvider: ProviderInfo = {
  id: 'ollama',
  name: 'Ollama',
  internalId: 'ollama-internal',
  status: 'started',
  inferenceConnections: [
    {
      id: 'conn-1',
      name: 'Ollama Local',
      type: 'local',
      status: 'started',
      llmMetadata: { name: 'ollama' },
      models: [{ label: 'llama3.2:3b' }],
    },
  ],
  inferenceProviderConnectionCreation: false,
} as unknown as ProviderInfo;

/** The select of the gateway, displayed before the one of the project. */
function getGatewaySelector(): HTMLElement {
  const [gatewaySelector] = screen.getAllByRole('combobox');
  assert(gatewaySelector);
  return gatewaySelector;
}

function getSelectedProject(): string | undefined {
  return screen.getByRole('button', { name: 'Project' }).textContent?.trim();
}

async function selectProject(displayName: string): Promise<void> {
  await fireEvent.click(screen.getByRole('button', { name: 'Project' }));
  await fireEvent.click(screen.getByRole('button', { name: displayName }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(window.listSecrets).mockResolvedValue([]);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  HTMLElement.prototype.animate = vi.fn().mockReturnValue({
    finished: Promise.resolve(),
    cancel: vi.fn(),
    onfinish: null,
  });
  vi.mocked(agentsStore).agentInfos = writable<AgentInfo[]>([
    {
      id: 'opencode',
      name: 'OpenCode',
      description: 'Open-source agent.',
      command: 'opencode',
      tags: ['Recommended'],
      destinationSkillsFolder: '/home/test/.opencode/skills',
      supportedModelTypes: [{ name: 'anthropic' }, { name: 'openai' }, { name: 'ollama' }, { name: 'gemini' }],
    },
    {
      id: 'claude',
      name: 'Claude Code',
      description: 'Anthropic Claude.',
      command: 'claude',
      tags: ['Cloud'],
      destinationSkillsFolder: '/home/test/.claude/skills',
      supportedModelTypes: [{ name: 'anthropic' }],
    },
    {
      id: 'goose',
      name: 'Goose',
      description: 'Autonomous coding agent.',
      command: 'goose',
      destinationSkillsFolder: '/home/test/.agents/skills',
      supportedModelTypes: [{ name: 'anthropic' }, { name: 'openai' }, { name: 'ollama' }, { name: 'gemini' }],
    },
  ]);
  vi.mocked(addonsStore).addons = writable<Addon[]>([]);
  vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([]);
  vi.mocked(hostPresetsStore).hostPresets = writable<HostPreset[]>([]);
  vi.mocked(mcpStore).mcpRemoteServerInfos = writable<MCPRemoteServerInfo[]>([]);
  vi.mocked(secretVaultStore).secretVaultInfos = writable<readonly SecretVaultInfo[]>([]);
  setProviders([mockAnthropicProvider]);
  vi.mocked(ragStore).ragEnvironments = writable<RagEnvironment[]>([]);
  vi.mocked(modelCatalogStore).disabledModels = writable<Set<string>>(new Set());
  vi.mocked(modelCatalogStore.isModelEnabled).mockImplementation(
    (disabled: Set<string>, providerId: string, label: string): boolean => !disabled.has(`${providerId}::${label}`),
  );
  vi.mocked(modelCatalogStore.modelKey).mockImplementation(
    (providerId: string, label: string): string => `${providerId}::${label}`,
  );
  vi.mocked(modelCatalogStore.modelSelectionKey).mockImplementation(
    (providerId: string, connectionId: string, label: string): string => `${providerId}::${connectionId}::${label}`,
  );
  vi.mocked(sandboxTemplatesStore).sandboxTemplateInfos = writable<readonly SandboxTemplateInfo[]>([]);
  vi.mocked(openshellGatewaysStore).openshellGateways = writable([
    {
      canStop: false,
      canStart: false,
      name: 'kaiden',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  vi.mocked(openshellSandboxesStore).allOpenshellSandboxes = writable<(SandboxInfo & { gatewayName: string })[]>([]);
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(false);
  vi.mocked(window.checkAgentSandboxGlobalConfigExists).mockResolvedValue(false);
  vi.mocked(window.createAgentSandbox).mockResolvedValue({ id: 'ws-1' });
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 0 });
  projectInfos.set([
    { name: 'my-repo', displayName: 'My repo', path: '/home/user/my-repo' },
    { name: 'existing-project', displayName: 'Existing project', path: '/home/user/existing-project' },
    { name: 'a'.repeat(20), displayName: 'Long name', path: '/home/user/long-name' },
  ]);
  resetDraft();
});

test('Expect page title displayed', () => {
  render(AgentSandboxCreate);

  expect(screen.getByText('Create Coding Agent Sandbox')).toBeInTheDocument();
});

test('Expect wizard stepper rendered with all five step labels', () => {
  render(AgentSandboxCreate);

  expect(screen.getByRole('navigation', { name: 'Wizard progress' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Sandbox step' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Agent & Model step' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Tools & Secrets step' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'File System step' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Networking step' })).toBeInTheDocument();
});

test('Expect sandbox step content shown on initial render', () => {
  render(AgentSandboxCreate);

  expect(screen.getByRole('heading', { name: 'Sandbox' })).toBeInTheDocument();
  expect(screen.getByText(/Choose the project to work on/)).toBeInTheDocument();
});

test('Expect no project selected by default', async () => {
  render(AgentSandboxCreate);
  expect(screen.getByRole('button', { name: 'Project' })).toBeInTheDocument();
  expect(getSelectedProject()).toBe('No project');

  await fireEvent.input(screen.getByPlaceholderText('e.g., front-refactor'), { target: { value: 'scratch' } });
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'scratch', project: undefined, sourcePath: undefined }),
  );
});

test('creates the sandbox in the project selected before opening the wizard', async () => {
  initializeDraftForProject({ name: 'my-repo', displayName: 'My repo', path: '/home/user/my-repo' });
  render(AgentSandboxCreate);
  expect(getSelectedProject()).toBe('My repo');
  expect(screen.getByText('/home/user/my-repo')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByPlaceholderText('e.g., front-refactor')).toHaveValue('my-repo'));

  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'my-repo', project: 'my-repo', sourcePath: undefined }),
  );
});

test('suggests the sandbox name of the selected project until it is edited', async () => {
  render(AgentSandboxCreate);
  const nameInput = screen.getByPlaceholderText('e.g., front-refactor');

  await selectProject('My repo');
  expect(nameInput).toHaveValue('my-repo');
  await selectProject('No project');
  expect(nameInput).toHaveValue('');

  await fireEvent.input(nameInput, { target: { value: 'edited' } });
  await selectProject('My repo');
  expect(nameInput).toHaveValue('edited');
});

test.each<[string, string | undefined]>([
  ['with no project yet', undefined],
  ['instead of the selected one', 'My repo'],
])('selects the project added from the wizard, %s', async (_, previous) => {
  if (!previous) projectInfos.set([]);
  const added: ProjectInfo = { name: 'web', displayName: 'web', path: '/home/user/web' };
  vi.mocked(window.analyzeProjectFolder).mockResolvedValue({ path: added.path });
  vi.mocked(window.createProject).mockImplementation(async () => {
    projectInfos.update(projects => [...projects, added]);
    return added;
  });
  render(AgentSandboxCreate);
  if (previous) await selectProject(previous);

  await fireEvent.click(screen.getByRole('button', { name: 'Add a project' }));
  await fireEvent.input(screen.getByLabelText('Folder'), { target: { value: added.path } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add project' })).toBeEnabled());
  await fireEvent.click(screen.getByRole('button', { name: 'Add project' }));

  await waitFor(() => expect(getSelectedProject()).toBe('web'));
  expect(screen.queryByLabelText('Folder')).not.toBeInTheDocument();
  expect(handleNavigation).not.toHaveBeenCalled();
});

test('Expect sandbox name input rendered', () => {
  render(AgentSandboxCreate);

  expect(screen.getByPlaceholderText('e.g., front-refactor')).toBeInTheDocument();
});

test('Expect description section is collapsed by default', () => {
  render(AgentSandboxCreate);

  expect(screen.queryByRole('textbox', { name: 'Description' })).not.toBeInTheDocument();
});

test('Expect description section expands when toggle clicked', async () => {
  render(AgentSandboxCreate);

  await fireEvent.click(screen.getByRole('button', { name: /Description/ }));

  expect(screen.getByRole('textbox', { name: 'Description' })).toBeInTheDocument();
});

test('Expect gateway selector hidden when only one gateway is available', () => {
  render(AgentSandboxCreate);

  expect(screen.queryByRole('button', { name: 'Gateway' })).not.toBeInTheDocument();
});

test('Expect gateway selector defaults to the active OpenShell gateway when multiple gateways are available', async () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  render(AgentSandboxCreate);

  await selectProject('My repo');

  const gatewaySelector = getGatewaySelector();
  expect(gatewaySelector).toHaveValue('remote');
  expect(screen.queryByRole('option', { name: 'Select a gateway' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Continue' })).not.toBeDisabled();

  await fireEvent.change(gatewaySelector, { target: { value: 'local' } });

  expect(gatewaySelector).toHaveValue('local');
  expect(screen.getByRole('button', { name: 'Continue' })).not.toBeDisabled();
});

test('Expect selected gateway included when creating a sandbox', async () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  render(AgentSandboxCreate);

  await fireEvent.change(getGatewaySelector(), { target: { value: 'remote' } });
  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(expect.objectContaining({ gateway: 'remote' }));
});

test('does not offer gateways while their reachability state is unavailable', () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    { canStop: false, canStart: false, name: 'local', endpoint: 'http://localhost:17670', active: true },
    { canStop: false, canStart: false, name: 'remote', endpoint: 'https://remote.example.com', active: false },
  ]);

  render(AgentSandboxCreate);

  expect(screen.queryByRole('option', { name: /local/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /remote/ })).not.toBeInTheDocument();
});

test('does not offer unreachable gateways for sandbox creation', () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'stopped',
      endpoint: 'http://localhost:17671',
      active: false,
      gatewayState: { reachable: false, health: 'unknown', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);

  render(AgentSandboxCreate);

  expect(screen.getByRole('option', { name: /local/ })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: /remote/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /stopped/ })).not.toBeInTheDocument();
});

test('does not offer version-incompatible gateways for sandbox creation', () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      name: 'compatible-1',
      endpoint: 'http://localhost:17670',
      canStop: false,
      canStart: false,
      active: true,
      version: MIN_GATEWAY_VERSION,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      name: 'compatible-2',
      endpoint: 'http://localhost:17672',
      canStop: false,
      canStart: false,
      active: false,
      version: MIN_GATEWAY_VERSION,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      name: 'outdated',
      endpoint: 'http://localhost:17671',
      canStop: false,
      canStart: false,
      active: false,
      version: '0.0.100',
      gatewayState: { reachable: true, health: 'healthy', compatible: false },
    },
    {
      name: 'no-version',
      endpoint: 'https://remote.example.com',
      canStop: false,
      canStart: false,
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: false },
    },
  ]);

  render(AgentSandboxCreate);

  expect(screen.getByRole('option', { name: /compatible-1/ })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: /compatible-2/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /outdated/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /no-version/ })).not.toBeInTheDocument();
});

test('user-selected gateway is preserved across store updates', async () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  render(AgentSandboxCreate);

  const gatewaySelector = getGatewaySelector();
  expect(gatewaySelector).toHaveValue('local');

  await fireEvent.change(gatewaySelector, { target: { value: 'remote' } });
  expect(gatewaySelector).toHaveValue('remote');

  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);

  await waitFor(() => {
    expect(gatewaySelector).toHaveValue('remote');
  });
});

test('falls back to active gateway when selected gateway becomes unreachable', async () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'extra',
      endpoint: 'https://extra.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  render(AgentSandboxCreate);

  await fireEvent.change(getGatewaySelector(), { target: { value: 'remote' } });
  expect(getGatewaySelector()).toHaveValue('remote');

  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: false, health: 'unknown', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'extra',
      endpoint: 'https://extra.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);

  await waitFor(() => {
    expect(wizard.draft.selectedGateway).toBe('local');
  });
});

test('clears selected gateway when all gateways become unreachable', async () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  render(AgentSandboxCreate);

  expect(wizard.draft.selectedGateway).toBe('local');

  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: false, health: 'unknown', compatible: true },
    },
  ]);

  await waitFor(() => {
    expect(wizard.draft.selectedGateway).toBe('');
  });
});

test('Expect Continue button rendered on step 1', () => {
  render(AgentSandboxCreate);

  expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
});

test('Expect Continue button disabled when source is empty', () => {
  render(AgentSandboxCreate);

  expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
});

test('Expect Continue button enabled when name and source are filled', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');

  expect(screen.getByRole('button', { name: 'Continue' })).not.toBeDisabled();
});

test('Expect Continue button enabled when sourcePath is empty but sandbox name is filled', async () => {
  render(AgentSandboxCreate);

  await fireEvent.input(screen.getByPlaceholderText('e.g., front-refactor'), {
    target: { value: 'my-sandbox' },
  });

  expect(screen.getByRole('button', { name: 'Continue' })).not.toBeDisabled();
});

test('Expect Continue button disabled when sandbox name exceeds hostname limit', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.input(screen.getByPlaceholderText('e.g., front-refactor'), {
    target: { value: 'a'.repeat(20) },
  });

  expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  expect(screen.getByText(/must not exceed 19 characters/)).toBeInTheDocument();
});

test('Expect project-derived name sanitized to fit hostname limit', async () => {
  render(AgentSandboxCreate);

  await selectProject('Long name');

  expect((screen.getByPlaceholderText('e.g., front-refactor') as HTMLInputElement).value).toBe('a'.repeat(19));
  expect(screen.getByRole('button', { name: 'Continue' })).not.toBeDisabled();
});

test('Expect use-all-defaults button on step 1', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');

  expect(screen.getByRole('button', { name: 'Use all defaults and create sandbox' })).not.toBeDisabled();
});

test('Expect use-all-defaults button disabled on step 1 when source is empty', () => {
  render(AgentSandboxCreate);

  expect(screen.getByRole('button', { name: 'Use all defaults and create sandbox' })).toBeDisabled();
});

test('Expect Cancel button always visible', () => {
  render(AgentSandboxCreate);

  expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
});

test('Expect Back button not visible on first step', () => {
  render(AgentSandboxCreate);

  expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
});

test('Expect sandbox security message displayed with step counter', () => {
  render(AgentSandboxCreate);

  expect(screen.getByText(/Step 1 of 5 · Sandbox will run in a secured environment/)).toBeInTheDocument();
});

test('Expect navigating to agent & model step shows coding agent options', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

  expect(screen.getAllByText('Coding Agent').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText('Claude Code')).toBeInTheDocument();
  expect(screen.getByText('Goose')).toBeInTheDocument();
  expect(screen.getAllByText('OpenCode').length).toBeGreaterThanOrEqual(1);
  expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
});

test('Expect Start Workspace button visible on last step', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');

  for (let i = 0; i < wizardStepCount - 1; i++) {
    await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  }

  expect(screen.getByRole('button', { name: 'Start Sandbox' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
});

test('Expect custom mounts section shown when Custom Paths selected on filesystem step', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');
  // Workspace → Agent & Model → Tools & Secrets → File System
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

  await fireEvent.click(screen.getByRole('radio', { name: 'Use Custom Paths' }));

  expect(screen.getByPlaceholderText('/path/on/host')).toBeInTheDocument();
  expect(screen.getByPlaceholderText('Leave empty to place the folder at /sandbox/<folder name>')).toBeInTheDocument();
  expect(
    screen.getByText(
      'Mount host directories into the sandbox. Only the sandbox working directory and /tmp are writable by default; ' +
        'leave the target empty to place the folder at /sandbox/<folder name>.',
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add Another Mount' })).toBeInTheDocument();
});

async function navigateToToolsSecretsStep(): Promise<void> {
  await selectProject('My repo');
  // Workspace → Agent & Model → Tools & Secrets
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

async function expandCustomize(): Promise<void> {
  await fireEvent.click(screen.getByRole('button', { name: /Customize skills, MCP servers, vault, and knowledges/ }));
}

test('Expect summary card and customize toggle on tools & secrets step', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();

  expect(screen.getByText(/Everything available is included/)).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: /Customize skills, MCP servers, vault, and knowledges/ }),
  ).toBeInTheDocument();
});

test('Expect secrets section visible after expanding customize', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('Secret Vault')).toBeInTheDocument();
  expect(screen.getByText('Select secrets from your vault to make available in the sandbox')).toBeInTheDocument();
});

test('Expect secrets empty state shown when vault is empty', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('No secrets in your vault yet.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Open Vault' })).toBeInTheDocument();
});

test('Expect secrets listed from the selected gateway', async () => {
  vi.mocked(openshellGatewaysStore).openshellGateways.set([
    {
      canStop: false,
      canStart: false,
      name: 'local',
      endpoint: 'http://localhost:17670',
      active: true,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote',
      endpoint: 'https://remote.example.com',
      active: false,
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  vi.mocked(window.listSecrets).mockImplementation(async gateway =>
    gateway === 'remote'
      ? [
          {
            name: 'github-token',
            type: 'github',
            description: 'Personal access token',
            gateway: 'remote',
          },
          {
            name: 'anthropic-key',
            type: 'anthropic',
            description: 'API key',
            gateway: 'remote',
          },
        ]
      : [
          {
            name: 'local-only-secret',
            type: 'generic',
            description: 'Only available on the local gateway',
            gateway: 'local',
          },
        ],
  );

  render(AgentSandboxCreate);

  await fireEvent.change(getGatewaySelector(), { target: { value: 'remote' } });
  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('github-token')).toBeInTheDocument();
  expect(screen.getByText('anthropic-key')).toBeInTheDocument();
  expect(screen.queryByText('local-only-secret')).not.toBeInTheDocument();
  expect(window.listSecrets).toHaveBeenCalledWith('remote');
  expect(screen.getByText('Secret Vault')).toBeInTheDocument();
  expect(screen.queryByText('No secrets in your vault yet.')).not.toBeInTheDocument();
});

test('Expect stale secret selections cleared and Continue disabled while gateway secrets load', async () => {
  let resolveSecrets: (secrets: { name: string; type: string; description: string; gateway: string }[]) => void;
  vi.mocked(window.listSecrets).mockImplementation(
    () =>
      new Promise(resolve => {
        resolveSecrets = resolve;
      }),
  );
  wizard.draft.selectedSecretIds = ['local-only-secret'];

  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();

  expect(wizard.draft.selectedSecretIds).toEqual([]);
  expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

  resolveSecrets!([
    { name: 'remote-secret', type: 'generic', description: 'Remote gateway secret', gateway: 'remote' },
  ]);

  await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).not.toBeDisabled());
});

test('Expect Open Vault button navigates to secret vault', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();
  await fireEvent.click(screen.getByRole('button', { name: 'Open Vault' }));

  expect(handleNavigation).toHaveBeenCalledWith({ page: 'secret-vault' });
});

test('Expect skills section visible after expanding customize', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('Skills')).toBeInTheDocument();
  expect(screen.getByText('Select the capabilities your agent should have')).toBeInTheDocument();
});

test('Expect skills empty state shown when no skills available', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('No skills available yet.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Manage Skills' })).toBeInTheDocument();
});

test('Expect skills listed when store has entries', async () => {
  vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([
    {
      name: 'kubernetes',
      description: 'Deploy & manage clusters',
      path: '/skills/kubernetes',
      enabled: true,
      managed: false,
    },
    {
      name: 'code-review',
      description: 'Analyze code quality & security',
      path: '/skills/code-review',
      enabled: true,
      managed: true,
    },
  ]);

  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('kubernetes')).toBeInTheDocument();
  expect(screen.getByText('code-review')).toBeInTheDocument();
  expect(screen.queryByText('No skills available yet.')).not.toBeInTheDocument();
});

test.each([
  { managed: false, expectedGroup: 'Pre-built', unexpectedGroup: 'Custom' },
  { managed: true, expectedGroup: 'Custom', unexpectedGroup: 'Pre-built' },
])('Expect managed=$managed maps to the correct group', async ({ managed, expectedGroup, unexpectedGroup }) => {
  vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([
    {
      name: 'sample-skill',
      description: 'Sample description',
      path: '/skills/sample-skill',
      enabled: true,
      managed,
    },
  ]);

  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText(expectedGroup)).toBeInTheDocument();
  expect(screen.queryByText(unexpectedGroup)).not.toBeInTheDocument();
});

test('Expect disabled skills excluded from wizard checklist', async () => {
  vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([
    {
      name: 'kubernetes',
      description: 'Deploy & manage clusters',
      path: '/skills/kubernetes',
      enabled: true,
      managed: false,
    },
    {
      name: 'code-review',
      description: 'Analyze code quality & security',
      path: '/skills/code-review',
      enabled: false,
      managed: true,
    },
  ]);

  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('kubernetes')).toBeInTheDocument();
  expect(screen.queryByText('code-review')).not.toBeInTheDocument();
});

test('Expect createAgentSandbox excludes disabled skill paths', async () => {
  vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([
    {
      name: 'kubernetes',
      description: 'Deploy & manage clusters',
      path: '/home/user/.kaiden/skills/kubernetes',
      enabled: true,
      managed: false,
    },
    {
      name: 'code-review',
      description: 'Analyze code quality',
      path: '/home/user/.kaiden/skills/code-review',
      enabled: false,
      managed: true,
    },
  ]);
  wizard.draft.selectedSkillIds = ['kubernetes'];

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      skills: ['/home/user/.kaiden/skills/kubernetes'],
    }),
  );
});

test('Expect Manage Skills button navigates to skills page', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();
  await fireEvent.click(screen.getByRole('button', { name: 'Manage Skills' }));

  expect(handleNavigation).toHaveBeenCalledWith({ page: 'skills' });
});

test('Expect createAgentSandbox called with skill paths', async () => {
  vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([
    {
      name: 'kubernetes',
      description: 'Deploy & manage clusters',
      path: '/home/user/.kaiden/skills/kubernetes',
      enabled: true,
      managed: false,
    },
    {
      name: 'code-review',
      description: 'Analyze code quality',
      path: '/home/user/.kaiden/skills/code-review',
      enabled: true,
      managed: true,
    },
  ]);
  wizard.draft.selectedSkillIds = ['kubernetes', 'code-review'];

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      skills: ['/home/user/.kaiden/skills/kubernetes', '/home/user/.kaiden/skills/code-review'],
    }),
  );
});

test('Expect createAgentSandbox called without skills when none available', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      skills: undefined,
    }),
  );
});

test('Expect createAgentSandbox called with secret ids when vault has entries', async () => {
  vi.mocked(secretVaultStore).secretVaultInfos = writable<readonly SecretVaultInfo[]>([
    {
      id: 'github-token',
      name: 'GitHub Token',
      gateway: 'local',
      type: 'github',
      description: 'Personal access token',
    },
    {
      id: 'anthropic-key',
      name: 'Anthropic Key',
      gateway: 'local',
      type: 'anthropic',
      description: 'API key',
    },
  ]);
  wizard.draft.selectedSecretIds = ['github-token', 'anthropic-key'];

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      secrets: ['github-token', 'anthropic-key'],
    }),
  );
});

test('Expect createAgentSandbox called without secrets when vault is empty', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      secrets: undefined,
    }),
  );
});

test('Expect Knowledges section visible after expanding customize', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('Knowledges')).toBeInTheDocument();
  expect(screen.getByText('Optional retrieval context for the agent')).toBeInTheDocument();
});

test('Expect Knowledges empty state shown when no knowledge bases available', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('No knowledge bases available yet.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Manage Knowledges' })).toBeInTheDocument();
});

test('Expect knowledge bases listed with provider display name and source count', async () => {
  setProviders([{ id: 'milvus', name: 'Milvus' } as ProviderInfo]);
  vi.mocked(ragStore).ragEnvironments = writable<RagEnvironment[]>([
    {
      name: 'kubernetes-knowledges',
      ragConnection: { name: 'my-connection', providerId: 'milvus' },
      chunkerConnection: { id: 'docling', providerId: 'milvus' },
      mcpServer: { id: 'kb-mcp', name: 'kb-mcp' } as MCPRemoteServerInfo,
      files: [
        { path: '/docs/k8s.md', status: 'indexed' },
        { path: '/docs/pods.md', status: 'indexed' },
      ],
    },
  ]);

  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();

  expect(screen.getByText('kubernetes-knowledges')).toBeInTheDocument();
  expect(screen.getByText('Milvus · 2 sources')).toBeInTheDocument();
  expect(screen.queryByText('No knowledge bases available yet.')).not.toBeInTheDocument();
});

test('Expect Manage Knowledges button navigates to rag environments page', async () => {
  render(AgentSandboxCreate);

  await navigateToToolsSecretsStep();
  await expandCustomize();
  await fireEvent.click(screen.getByRole('button', { name: 'Manage Knowledges' }));

  expect(handleNavigation).toHaveBeenCalledWith({ page: 'rag-environments' });
});

async function navigateToNetworkingStep(): Promise<void> {
  await selectProject('My repo');
  // Workspace → Agent & Model → Tools & Secrets → File System → Networking
  for (let i = 0; i < 4; i++) {
    await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  }
}

test('Expect networking step shows Network Policy heading', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect(screen.getByText('Network Policy')).toBeInTheDocument();
  expect(screen.getByText('Outbound network for this sandbox')).toBeInTheDocument();
});

test('Expect three network options rendered with Agent mode disabled and Unrestricted absent', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect(screen.getByRole('radio', { name: 'Use Deny All' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Use Developer Preset' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Use Agent mode' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Use Agent mode' })).toBeDisabled();
  expect(screen.queryByRole('radio', { name: 'Use Unrestricted' })).not.toBeInTheDocument();
  expect(screen.queryByRole('radio', { name: 'Use Allow all outbound' })).not.toBeInTheDocument();
});

test('Expect clicking disabled Agent mode does not change selection', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  await userEvent.click(screen.getByRole('radio', { name: 'Use Agent mode' }));

  expect(screen.getByRole('radio', { name: 'Use Developer Preset' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Use Agent mode' })).not.toBeChecked();
});

test('Expect Developer Preset selected by default on networking step', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect(screen.getByRole('radio', { name: 'Use Developer Preset' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Use Deny All' })).not.toBeChecked();
});

test('Expect selecting Deny All updates the radio', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  await fireEvent.click(screen.getByRole('radio', { name: 'Use Deny All' }));

  expect(screen.getByRole('radio', { name: 'Use Deny All' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'Use Developer Preset' })).not.toBeChecked();
});

test('Expect default agent from onboarding.defaultWorkspaceSettings when valid', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({ defaultAgent: 'claude' });

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.getConfigurationValue).toHaveBeenCalledWith('onboarding.defaultWorkspaceSettings');
  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'claude',
    }),
  );
});

test('Expect default agent falls back to opencode when setting is empty', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({ defaultAgent: '' });

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'opencode',
      network: {
        mode: 'deny',
        hosts: ['registry.npmjs.org', 'pypi.python.org'],
      },
    }),
  );
});

test('Expect default agent falls back to opencode when setting is unknown value', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({ defaultAgent: 'unknown-agent' });

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'opencode',
    }),
  );
});

test('Expect createAgentSandbox called with deny network when blocked selected', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Deny All' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      network: { mode: 'deny' },
    }),
  );
});

test('Expect createAgentSandbox called without network when agent_mode selected', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Agent mode' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      network: undefined,
    }),
  );
});

test('Expect default model from onboarding.defaultWorkspaceSettings when valid', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({
    defaultAgent: 'opencode',
    defaultAgentSettings: {
      opencode: {
        defaultModel: { providerId: 'claude', connectionId: 'conn-0', label: 'claude-sonnet-4' },
      },
    },
  });
  setProviders([mockAnthropicProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.getConfigurationValue).toHaveBeenCalledWith('onboarding.defaultWorkspaceSettings');
  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'anthropic::claude-sonnet-4::',
    }),
  );
});

test('Expect first compatible model used when defaultWorkspaceSettings has no model and providers exist', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({ defaultAgent: 'opencode' });
  setProviders([mockAnthropicProvider, mockOllamaProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'anthropic::claude-sonnet-4::',
    }),
  );
});

test('Expect use-all-defaults button disabled when no model available', async () => {
  setProviders([]);

  render(AgentSandboxCreate);

  await selectProject('My repo');

  expect(screen.getByRole('button', { name: 'Use all defaults and create sandbox' })).toBeDisabled();
});

test('Expect Continue button disabled on agent & model step when no model available', async () => {
  setProviders([]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

  expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
});

test('Expect Start Workspace button disabled when no model available', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');

  for (let i = 0; i < wizardStepCount - 1; i++) {
    await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  }

  setProviders([]);
  wizard.draft.selectedModel = undefined;

  await vi.waitFor(() => {
    expect(screen.getByRole('button', { name: 'Start Sandbox' })).toBeDisabled();
  });
});

test('Expect first compatible model used when defaultWorkspaceSettings is undefined and providers exist', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue(undefined);
  setProviders([mockOllamaProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      model: 'ollama::llama3.2:3b::',
    }),
  );
});

test('Expect custom hosts input shown when Deny All is selected on networking step', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Deny All' }));

  expect(screen.getByLabelText('Custom host 1')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add Another Host' })).toBeInTheDocument();
});

test('Expect custom hosts pre-populated with registry hosts when Developer Preset is selected', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect(screen.getByLabelText('Custom host 1')).toBeInTheDocument();
  expect((screen.getByLabelText('Custom host 1') as HTMLInputElement).value).toBe('registry.npmjs.org');
  expect((screen.getByLabelText('Custom host 2') as HTMLInputElement).value).toBe('pypi.python.org');
  expect(screen.getByRole('button', { name: 'Add Another Host' })).toBeInTheDocument();
});

test('Expect createAgentSandbox called with registry hosts plus custom host for Developer Preset', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  await fireEvent.click(screen.getByRole('button', { name: 'Add Another Host' }));
  await fireEvent.input(screen.getByLabelText('Custom host 3'), {
    target: { value: 'api.example.com' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      network: { mode: 'deny', hosts: ['registry.npmjs.org', 'pypi.python.org', 'api.example.com'] },
    }),
  );
});

test('Expect createAgentSandbox splits MCP servers into remote and command entries', async () => {
  vi.mocked(mcpStore).mcpRemoteServerInfos = writable<MCPRemoteServerInfo[]>([
    {
      id: 'mcp-remote',
      name: 'GitHub MCP',
      description: 'Repos & PRs',
      url: 'https://mcp.github.com/sse',
      setupType: 'remote',
      infos: { internalProviderId: 'p1', serverId: 's1', remoteId: 1 },
      tools: { 'list-repos': {} },
    },
    {
      id: 'mcp-pkg',
      name: 'NPM MCP',
      description: 'Node MCP server',
      url: '',
      setupType: 'package',
      commandSpec: { command: 'npx', args: ['@example/mcp@1.0.0'] },
      infos: { internalProviderId: 'p2', serverId: 's2', remoteId: 0 },
      tools: {},
    },
  ]);
  wizard.draft.selectedMcpIds = ['mcp-remote', 'mcp-pkg'];

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mcp: {
        servers: [{ name: 'GitHub MCP', url: 'https://mcp.github.com/sse' }],
        commands: [{ name: 'NPM MCP', command: 'npx', args: ['@example/mcp@1.0.0'], env: undefined }],
      },
    }),
  );
});

describe('host presets', () => {
  beforeEach(() => {
    vi.mocked(hostPresetsStore).hostPresets = writable<HostPreset[]>([
      {
        id: 'github',
        name: 'GitHub',
        description: 'Clone repositories',
        hosts: [{ hostname: 'github.com' }, { hostname: '*.github.com' }],
      },
      { id: 'npm', name: 'npm', hosts: [{ hostname: 'registry.npmjs.org' }] },
    ]);
  });

  test('Expect registered presets listed with their hosts and none selected', async () => {
    render(AgentSandboxCreate);

    await navigateToNetworkingStep();

    expect(screen.getByText('Host Presets')).toBeInTheDocument();
    expect(screen.getByText('Clone repositories · github.com, *.github.com')).toBeInTheDocument();
    expect(screen.getByText('registry.npmjs.org')).toBeInTheDocument();
    expect(screen.getByText('0 of 2 selected')).toBeInTheDocument();
  });

  test('Expect ids of the selected presets passed to createAgentSandbox', async () => {
    render(AgentSandboxCreate);

    await navigateToNetworkingStep();
    await fireEvent.click(screen.getByRole('button', { name: 'GitHub' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        network: { mode: 'deny', hosts: ['registry.npmjs.org', 'pypi.python.org'] },
        hostPresets: ['github'],
      }),
    );
  });

  test('Expect no preset passed to createAgentSandbox when none is selected', async () => {
    render(AgentSandboxCreate);

    await navigateToNetworkingStep();
    await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(expect.objectContaining({ hostPresets: undefined }));
  });

  test('Expect selected presets not passed to createAgentSandbox when the network is not restricted', async () => {
    render(AgentSandboxCreate);

    await navigateToNetworkingStep();
    await fireEvent.click(screen.getByRole('button', { name: 'GitHub' }));
    await fireEvent.click(screen.getByRole('radio', { name: 'Use Agent mode' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ network: undefined, hostPresets: undefined }),
    );
  });
});

test('Expect createAgentSandbox called with custom hosts only for Deny All with custom host', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Deny All' }));

  await fireEvent.input(screen.getByLabelText('Custom host 1'), {
    target: { value: 'internal.corp.io' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      network: { mode: 'deny', hosts: ['internal.corp.io'] },
    }),
  );
});

test('Expect Add Another Host button adds a new input field', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect(screen.queryByLabelText('Custom host 3')).not.toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Add Another Host' }));

  expect(screen.getByLabelText('Custom host 3')).toBeInTheDocument();
});

test('Expect Remove button removes a registry host', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect(screen.getByLabelText('Custom host 2')).toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Remove host 2' }));

  expect(screen.queryByLabelText('Custom host 2')).not.toBeInTheDocument();
});

test('Expect createAgentSandbox called without removed registry host for Developer Preset', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  await fireEvent.click(screen.getByRole('button', { name: 'Remove host 1' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      network: { mode: 'deny', hosts: ['pypi.python.org'] },
    }),
  );
});

test('Expect Deny All resets to empty host list when switching from Developer Preset', async () => {
  render(AgentSandboxCreate);

  await navigateToNetworkingStep();

  expect((screen.getByLabelText('Custom host 1') as HTMLInputElement).value).toBe('registry.npmjs.org');

  await fireEvent.click(screen.getByRole('radio', { name: 'Use Deny All' }));

  expect((screen.getByLabelText('Custom host 1') as HTMLInputElement).value).toBe('');
});

test('Expect createAgentSandbox called with sandboxConfiguration from settings for selected agent', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({
    defaultAgent: 'claude',
    defaultAgentSettings: {
      claude: {
        defaultModel: { providerId: 'claude', connectionId: 'conn-0', label: 'claude-sonnet-4' },
        workspaceConfiguration: {
          environment: [
            { name: 'CLAUDE_CODE_USE_VERTEX', value: '1' },
            { name: 'CLOUD_ML_REGION', value: 'us-east5' },
          ],
          mounts: [
            {
              host: '$HOME/.config/gcloud/application_default_credentials.json',
              target: '$HOME/.config/gcloud/application_default_credentials.json',
              ro: true,
            },
          ],
        },
      },
    },
  });
  setProviders([mockAnthropicProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'claude',
      sandboxConfiguration: {
        environment: [
          { name: 'CLAUDE_CODE_USE_VERTEX', value: '1' },
          { name: 'CLOUD_ML_REGION', value: 'us-east5' },
        ],
        mounts: [
          {
            host: '$HOME/.config/gcloud/application_default_credentials.json',
            target: '$HOME/.config/gcloud/application_default_credentials.json',
            ro: true,
          },
        ],
      },
    }),
  );
});

test('Expect sandboxConfiguration undefined when no settings for selected agent', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({
    defaultAgent: 'opencode',
    defaultAgentSettings: {
      opencode: {
        defaultModel: { providerId: 'claude', connectionId: 'conn-0', label: 'claude-sonnet-4' },
      },
    },
  });
  setProviders([mockAnthropicProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'opencode',
      sandboxConfiguration: undefined,
    }),
  );
});

test('Expect sandboxConfiguration looked up by agent id directly', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({
    defaultAgent: 'claude',
    defaultAgentSettings: {
      claude: {
        workspaceConfiguration: {
          environment: [{ name: 'CLAUDE_CODE_USE_VERTEX', value: '1' }],
        },
      },
    },
  });
  setProviders([mockAnthropicProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'claude',
      sandboxConfiguration: {
        environment: [{ name: 'CLAUDE_CODE_USE_VERTEX', value: '1' }],
      },
    }),
  );
});

test('Expect tilde mount paths normalized to $HOME in sandboxConfiguration', async () => {
  vi.mocked(window.getConfigurationValue).mockResolvedValue({
    defaultAgent: 'claude',
    defaultAgentSettings: {
      claude: {
        workspaceConfiguration: {
          mounts: [
            {
              host: '~/.config/gcloud/application_default_credentials.json',
              target: '~/.config/gcloud/application_default_credentials.json',
              ro: true,
            },
          ],
        },
      },
    },
  });
  setProviders([mockAnthropicProvider]);

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      sandboxConfiguration: {
        mounts: [
          {
            host: '$HOME/.config/gcloud/application_default_credentials.json',
            target: '$HOME/.config/gcloud/application_default_credentials.json',
            ro: true,
          },
        ],
      },
    }),
  );
});

async function navigateToFileSystemStep(): Promise<void> {
  await selectProject('My repo');
  // Workspace → Agent & Model → Tools & Secrets → File System
  for (let i = 0; i < 3; i++) {
    await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  }
}

test('Expect createAgentSandbox called without mounts when workspace (default) file access selected', async () => {
  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mounts: undefined,
    }),
  );
});

test('Expect createAgentSandbox called with custom mounts when Custom Paths selected', async () => {
  render(AgentSandboxCreate);

  await navigateToFileSystemStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Custom Paths' }));

  await fireEvent.input(screen.getByLabelText('Host path 1'), {
    target: { value: '/home/user/data' },
  });
  await fireEvent.input(screen.getByLabelText('Target path 1'), {
    target: { value: '/workspace/data' },
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mounts: [{ host: '/home/user/data', target: '/workspace/data', ro: false }],
    }),
  );
});

test('Expect createAgentSandbox called with ro:true when read-only toggled for custom mount', async () => {
  render(AgentSandboxCreate);

  await navigateToFileSystemStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Custom Paths' }));

  await fireEvent.input(screen.getByLabelText('Host path 1'), {
    target: { value: '/home/user/data' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Toggle read-only for mount 1' }));

  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mounts: [{ host: '/home/user/data', target: 'data', ro: true }],
    }),
  );
});

test('Expect custom mount defaults target to the host folder name when target is empty', async () => {
  render(AgentSandboxCreate);

  await navigateToFileSystemStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Custom Paths' }));

  await fireEvent.input(screen.getByLabelText('Host path 1'), {
    target: { value: '/home/user/configs' },
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mounts: [{ host: '/home/user/configs', target: 'configs', ro: false }],
    }),
  );
});

test('Expect custom mount strips trailing separators when deriving target from host', async () => {
  render(AgentSandboxCreate);

  await navigateToFileSystemStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Custom Paths' }));

  await fireEvent.input(screen.getByLabelText('Host path 1'), {
    target: { value: '/home/user/data/' },
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mounts: [{ host: '/home/user/data/', target: 'data', ro: false }],
    }),
  );
});

test('Expect custom mount derives correct basename from Windows backslash host path', async () => {
  render(AgentSandboxCreate);

  await navigateToFileSystemStep();
  await fireEvent.click(screen.getByRole('radio', { name: 'Use Custom Paths' }));

  await fireEvent.input(screen.getByLabelText('Host path 1'), {
    target: { value: 'C:\\Users\\alice\\configs' },
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      mounts: [{ host: 'C:\\Users\\alice\\configs', target: 'configs', ro: false }],
    }),
  );
});

test('Expect checkAgentSandboxConfigExists called with the folder of the selected project', async () => {
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(false);

  render(AgentSandboxCreate);

  await selectProject('My repo');

  await vi.waitFor(() => {
    expect(window.checkAgentSandboxConfigExists).toHaveBeenCalledWith('/home/user/my-repo');
  });
});

test('Expect config-exists notification shown when existing config detected', async () => {
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByText(/existing sandbox configuration was found/)).toBeInTheDocument();
  });
  expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeInTheDocument();
});

test('Expect config-exists notification not shown when no existing config', async () => {
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(false);

  render(AgentSandboxCreate);

  await selectProject('My repo');

  await vi.waitFor(() => {
    expect(window.checkAgentSandboxConfigExists).toHaveBeenCalled();
  });
  expect(screen.queryByText(/existing sandbox configuration was found/)).not.toBeInTheDocument();
});

test('Expect Start sandbox as-is calls createAgentSandbox with model', async () => {
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeInTheDocument();
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Start sandbox as-is' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      project: 'existing-project',
      sourcePath: undefined,
      agent: 'opencode',
      model: 'anthropic::claude-sonnet-4::',
      name: 'existing-project',
    }),
  );
  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.not.objectContaining({
      replaceConfig: expect.anything(),
    }),
  );
});

test('Expect Start sandbox as-is button disabled when no model available', async () => {
  setProviders([]);
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeInTheDocument();
  });

  expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeDisabled();
});

test('Expect startWorkspace passes replaceConfig when configAction is replace and config exists', async () => {
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByLabelText('Replace existing')).toBeInTheDocument();
  });

  await fireEvent.click(screen.getByLabelText('Replace existing'));
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      replaceConfig: true,
    }),
  );
});

test('Expect startWorkspace does not pass replaceConfig when configAction is merge', async () => {
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByLabelText('Merge with existing')).toBeInTheDocument();
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  expect(window.createAgentSandbox).toHaveBeenCalledWith(
    expect.objectContaining({
      replaceConfig: undefined,
    }),
  );
});

test('Expect draft preserved when startAsIs fails', async () => {
  vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('creation failed'));
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeInTheDocument();
  });

  wizard.draft.currentStepIndex = 0;
  await fireEvent.click(screen.getByRole('button', { name: 'Start sandbox as-is' }));

  expect(wizard.draft.projectName).toBe('existing-project');
});

test('Expect draft preserved when startWorkspace fails', async () => {
  vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('creation failed'));
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 0 });

  render(AgentSandboxCreate);

  await selectProject('My repo');
  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  await vi.waitFor(() => {
    expect(window.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Agent Sandbox',
        type: 'error',
        message: expect.stringContaining('creation failed'),
      }),
    );
  });

  expect(wizard.draft.projectName).toBe('my-repo');
  expect(wizard.draft.sessionName).toBe('my-repo');
});

test('Expect error dialog shown when createAgentSandbox fails from Start Workspace button', async () => {
  vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('sandbox init failed'));
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 0 });

  render(AgentSandboxCreate);

  await selectProject('My repo');

  for (let i = 0; i < wizardStepCount - 1; i++) {
    await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  }

  await fireEvent.click(screen.getByRole('button', { name: 'Start Sandbox' }));

  await vi.waitFor(() => {
    expect(window.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Agent Sandbox',
        type: 'error',
        message: expect.stringContaining('sandbox init failed'),
      }),
    );
  });
});

test('Expect navigation still called when startAsIs fails', async () => {
  vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('creation failed'));
  vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);

  render(AgentSandboxCreate);

  await selectProject('Existing project');

  await vi.waitFor(() => {
    expect(screen.getByRole('button', { name: 'Start sandbox as-is' })).toBeInTheDocument();
  });

  await fireEvent.click(screen.getByRole('button', { name: 'Start sandbox as-is' }));

  await vi.waitFor(() => {
    expect(handleNavigation).toHaveBeenCalledWith({ page: 'agent-sandboxes' });
  });
});

test('Expect navigation still called when startWorkspace fails', async () => {
  vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('creation failed'));
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 0 });

  render(AgentSandboxCreate);

  await selectProject('My repo');

  await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

  await vi.waitFor(() => {
    expect(handleNavigation).toHaveBeenCalledWith({ page: 'agent-sandboxes' });
  });
});

const wizardStepCount = 5;

const sampleProject: SandboxTemplateInfo = {
  id: 'my-app',
  name: 'My App',
  description: 'A sample project',
  folder: '/home/user/my-app',
  skills: ['kubernetes'],
  mcpServers: ['mcp-github'],
  knowledges: [],
  secrets: ['github-token'],
  filesystem: { mode: 'project', mounts: [] },
  network: { mode: 'deny', hosts: ['registry.npmjs.org'] },
};

function setProjects(projects: SandboxTemplateInfo[]): void {
  vi.mocked(sandboxTemplatesStore).sandboxTemplateInfos = writable<readonly SandboxTemplateInfo[]>(projects);
}

describe('when projects exist', () => {
  beforeEach(() => {
    setProjects([sampleProject]);
  });

  test('Expect wizard still has five steps when projects exist', () => {
    render(AgentSandboxCreate);

    expect(screen.getByText(/Step 1 of 5/)).toBeInTheDocument();
  });

  test('project handoff shows the selection and preserves edits when project data changes', async () => {
    initializeDraftFromProject(sampleProject);
    render(AgentSandboxCreate);

    expect(screen.getByRole('option', { name: /My App/ })).toHaveAttribute('aria-selected', 'true');
    expect(getSelectedProject()).toBe('Folder of the template');
    expect(screen.getAllByText(sampleProject.folder)[0]).toBeInTheDocument();
    await fireEvent.input(screen.getByPlaceholderText('e.g., front-refactor'), { target: { value: 'edited-name' } });
    sandboxTemplatesStore.sandboxTemplateInfos.set([{ ...sampleProject, name: 'Updated project', folder: '/updated' }]);

    await waitFor(() => expect(screen.getByRole('option', { name: /Updated project/ })).toBeVisible());
    expect(screen.getByPlaceholderText('e.g., front-refactor')).toHaveValue('edited-name');
    expect(getSelectedProject()).toBe('Folder of the template');
    expect(screen.getAllByText(sampleProject.folder)[0]).toBeInTheDocument();
    expect(wizard.draft.selectedProjectId).toBe(sampleProject.id);
  });

  test('Expect Saved project accordion visible on sandbox step', () => {
    render(AgentSandboxCreate);

    expect(screen.getByRole('button', { name: /Saved template/ })).toBeInTheDocument();
  });

  test('Expect project selection cards rendered after expanding accordion', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));

    expect(screen.getByRole('option', { name: /None/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /My App/ })).toBeInTheDocument();
  });

  test('selecting a template uses its folder without a project', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(getSelectedProject()).toBe('Folder of the template');
    expect(wizard.draft.sourcePath).toBe('/home/user/my-app');
  });

  test('Expect selecting a project pre-fills session name', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect((screen.getByPlaceholderText('e.g., front-refactor') as HTMLInputElement).value).toBe('my-app');
  });

  test('Expect createAgentSandbox called with template id', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        template: 'my-app',
        project: undefined,
        sourcePath: '/home/user/my-app',
      }),
    );
  });

  test('shows the folder of the template after a project was selected, then unselected', async () => {
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectProject('No project');

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(getSelectedProject()).toBe('Folder of the template');
  });

  test('keeps the selected project when a template is selected, then cleared', async () => {
    render(AgentSandboxCreate);
    await selectProject('My repo');

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));
    expect(getSelectedProject()).toBe('My repo');

    await fireEvent.click(screen.getByRole('option', { name: /None/ }));
    expect(getSelectedProject()).toBe('My repo');
    expect(screen.getByPlaceholderText('e.g., front-refactor')).toHaveValue('my-repo');
  });

  test('Expect createAgentSandbox called without template when None selected', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));
    await fireEvent.click(screen.getByRole('option', { name: /None/ }));

    await selectProject('My repo');
    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        template: undefined,
      }),
    );
  });

  test('Expect selecting a project populates draft skill ids', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedSkillIds).toEqual(['kubernetes']);
  });

  test('Expect selecting a project populates draft MCP ids', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedMcpIds).toEqual(['mcp-github']);
  });

  test('Expect selecting a project populates draft secret ids', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedSecretIds).toEqual(['github-token']);
  });

  test('Expect selecting a project maps deny network with custom hosts to blocked mode', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedNetwork).toBe('blocked');
    expect(wizard.draft.hostsByMode['blocked']).toEqual(['registry.npmjs.org']);
  });

  test('Expect clearing project resets draft fields', async () => {
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));
    expect(wizard.draft.selectedProjectId).toBe('my-app');

    await fireEvent.click(screen.getByRole('option', { name: /None/ }));

    expect(wizard.draft.selectedProjectId).toBeUndefined();
    expect(wizard.draft.sourcePath).toBe('');
    expect(wizard.draft.sessionName).toBe('');
  });

  test('Expect clearing project restores all-selected defaults for resources', async () => {
    vi.mocked(skillsStore).skillInfos = writable<SkillInfo[]>([
      { name: 'kubernetes', description: 'K8s', path: '/skills/k8s', enabled: true, managed: false },
      { name: 'docker', description: 'Docker', path: '/skills/docker', enabled: true, managed: false },
    ]);
    vi.mocked(mcpStore).mcpRemoteServerInfos = writable<MCPRemoteServerInfo[]>([
      { id: 'mcp-1', name: 'MCP One', description: '', url: '', infos: {}, tools: {} } as MCPRemoteServerInfo,
    ]);

    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));
    expect(wizard.draft.selectedSkillIds).toEqual(['kubernetes']);
    expect(wizard.draft.selectedMcpIds).toEqual(['mcp-github']);

    await fireEvent.click(screen.getByRole('option', { name: /None/ }));

    expect(wizard.draft.selectedSkillIds).toEqual(['kubernetes', 'docker']);
    expect(wizard.draft.selectedMcpIds).toEqual(['mcp-1']);
  });
});

describe('start shortcut', () => {
  const myRepo: ProjectInfo = { name: 'my-repo', displayName: 'My repo', path: '/home/user/my-repo' };
  const existing: ProjectStartShortcut = { id: '1', template: 'my-app', agent: 'goose', model: 'openai::gpt::' };
  const saved = { template: 'my-app', agent: 'opencode', model: 'anthropic::claude-sonnet-4::' };

  function getOption(): HTMLElement {
    return screen.getByRole('checkbox', { name: 'Add to the Start button of My repo' });
  }

  async function selectTemplate(): Promise<void> {
    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));
  }

  beforeEach(() => {
    setProjects([sampleProject]);
    projectInfos.set([myRepo]);
  });

  test('is only offered with a project and a template', async () => {
    render(AgentSandboxCreate);
    expect(screen.queryByText(/Add to the Start button/)).not.toBeInTheDocument();

    await selectTemplate();
    expect(screen.queryByText(/Add to the Start button/)).not.toBeInTheDocument();

    await selectProject('My repo');
    expect(getOption()).toBeInTheDocument();
    expect(screen.getByText(/Listed as/)).toHaveTextContent('Listed as My App.');

    await fireEvent.click(screen.getByRole('option', { name: /None/ }));
    expect(screen.queryByText(/Add to the Start button/)).not.toBeInTheDocument();
  });

  test('is saved by default for the first shortcut of the project, once the sandbox is created', async () => {
    let finishCreation: (() => void) | undefined;
    vi.mocked(window.createAgentSandbox).mockReturnValue(
      new Promise(resolve => {
        finishCreation = (): void => resolve({ id: 'ws-1' });
      }),
    );
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectTemplate();
    expect(getOption()).toBeChecked();

    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));
    expect(window.createAgentSandbox).toHaveBeenCalled();
    expect(window.addProjectStartShortcut).not.toHaveBeenCalled();
    finishCreation?.();

    await waitFor(() => expect(window.addProjectStartShortcut).toHaveBeenCalledWith('my-repo', saved));
  });

  test('is not saved by default when the project already has a shortcut', async () => {
    projectInfos.set([{ ...myRepo, startShortcuts: [existing] }]);
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectTemplate();
    expect(getOption()).not.toBeChecked();

    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    await waitFor(() => expect(wizard.draft.projectName).toBeUndefined());
    expect(window.addProjectStartShortcut).not.toHaveBeenCalled();
  });

  test('keeps the choice of the user', async () => {
    projectInfos.set([{ ...myRepo, startShortcuts: [existing] }]);
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectTemplate();

    await fireEvent.click(getOption());
    expect(getOption()).toBeChecked();
    await fireEvent.click(getOption());
    expect(getOption()).not.toBeChecked();
    await fireEvent.click(getOption());
    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    await waitFor(() => expect(window.addProjectStartShortcut).toHaveBeenCalledWith('my-repo', saved));
  });

  test('is saved when the sandbox is started as-is', async () => {
    vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectTemplate();

    await fireEvent.click(await screen.findByRole('button', { name: /as-is/ }));

    await waitFor(() => expect(window.addProjectStartShortcut).toHaveBeenCalledWith('my-repo', saved));
  });

  test('is not saved when the sandbox cannot be created', async () => {
    vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('creation failed'));
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectTemplate();

    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    await waitFor(() => expect(window.showMessageBox).toHaveBeenCalled());
    expect(window.addProjectStartShortcut).not.toHaveBeenCalled();
  });

  test('reports a shortcut that cannot be saved without failing the creation', async () => {
    console.error = vi.fn();
    vi.mocked(window.addProjectStartShortcut).mockRejectedValue(new Error('disk full'));
    render(AgentSandboxCreate);
    await selectProject('My repo');
    await selectTemplate();

    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to add to the Start button: disk full'));
    expect(window.showMessageBox).not.toHaveBeenCalled();
    expect(wizard.draft.projectName).toBeUndefined();
  });

  test('opens ticked with the agent of the sandbox instead of the default one', async () => {
    vi.mocked(window.getConfigurationValue).mockResolvedValue({ defaultAgent: 'claude' });
    projectInfos.set([{ ...myRepo, startShortcuts: [existing] }]);
    initializeDraftForStartShortcut(myRepo, sampleProject, 'goose');

    render(AgentSandboxCreate);

    await waitFor(() => expect(wizard.draft.selectedAgent).toBe('goose'));
    expect(getOption()).toBeChecked();
  });

  test('uses the default agent when the one of the sandbox is not available', async () => {
    vi.mocked(window.getConfigurationValue).mockResolvedValue({ defaultAgent: 'claude' });
    initializeDraftForStartShortcut(myRepo, sampleProject, 'uninstalled');

    render(AgentSandboxCreate);

    await waitFor(() => expect(wizard.draft.selectedAgent).toBe('claude'));
  });
});

describe('project filesystem mapping', () => {
  test('Expect allow network maps to registries', async () => {
    const openNetProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'open-net',
      network: { mode: 'allow' },
    };
    wizard.draft.hostsByMode = {
      ...wizard.draft.hostsByMode,
      registries: ['stale.example.com'],
    };
    setProjects([openNetProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedNetwork).toBe('registries');
    expect(wizard.draft.hostsByMode['registries']).toEqual(['registry.npmjs.org', 'pypi.python.org']);
  });

  test('Expect deny network without hosts mapped to blocked mode', async () => {
    const blockedProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'blocked',
      network: { mode: 'deny' },
    };
    setProjects([blockedProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedNetwork).toBe('blocked');
  });

  test('Expect deny network with registry preset hosts mapped to registries mode', async () => {
    const registryProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'registry-preset',
      network: { mode: 'deny', hosts: ['registry.npmjs.org', 'pypi.python.org'] },
    };
    setProjects([registryProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedNetwork).toBe('registries');
    expect(wizard.draft.hostsByMode['registries']).toEqual(['registry.npmjs.org', 'pypi.python.org']);
  });

  test('Expect deny network with custom hosts mapped to blocked mode', async () => {
    const customHostsProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'custom-hosts',
      network: { mode: 'deny', hosts: ['internal.corp.local'] },
    };
    setProjects([customHostsProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedNetwork).toBe('blocked');
    expect(wizard.draft.hostsByMode['blocked']).toEqual(['internal.corp.local']);
  });

  test('Expect Deny All radio checked on networking step after selecting project with custom hosts', async () => {
    const customHostsProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'custom-hosts',
      network: { mode: 'deny', hosts: ['internal.corp.local'] },
    };
    setProjects([customHostsProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    for (let i = 0; i < 4; i++) {
      await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    }

    expect(screen.getByRole('radio', { name: 'Use Deny All' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Use Developer Preset' })).not.toBeChecked();
  });

  test('Expect Developer Preset radio checked on networking step after selecting project with registry preset', async () => {
    const registryProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'registry-preset',
      network: { mode: 'deny', hosts: ['registry.npmjs.org', 'pypi.python.org'] },
    };
    setProjects([registryProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    for (let i = 0; i < 4; i++) {
      await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    }

    expect(screen.getByRole('radio', { name: 'Use Developer Preset' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Use Deny All' })).not.toBeChecked();
  });

  test('Expect home mount mapped to custom file access', async () => {
    const homeProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'home-mount',
      filesystem: { mode: 'custom', mounts: [{ host: '$HOME', target: '$HOME', ro: false }] },
    };
    setProjects([homeProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedFileAccess).toBe('custom');
    expect(wizard.draft.customMounts).toEqual([{ host: '$HOME', target: '$HOME', ro: false }]);
  });

  test('Expect root mount mapped to custom file access', async () => {
    const rootProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'root-mount',
      filesystem: { mode: 'custom', mounts: [{ host: '/', target: '/', ro: false }] },
    };
    setProjects([rootProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedFileAccess).toBe('custom');
    expect(wizard.draft.customMounts).toEqual([{ host: '/', target: '/', ro: false }]);
  });

  test('Expect custom mounts mapped to custom file access', async () => {
    const customProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'custom-mounts',
      filesystem: {
        mode: 'custom',
        mounts: [{ host: '/data', target: '/workspace/data', ro: true }],
      },
    };
    setProjects([customProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedFileAccess).toBe('custom');
    expect(wizard.draft.customMounts).toEqual([{ host: '/data', target: '/workspace/data', ro: true }]);
  });

  test('Expect empty mounts mapped to workspace file access', async () => {
    const noMountProject: SandboxTemplateInfo = {
      ...sampleProject,
      id: 'no-mounts',
      filesystem: { mode: 'project', mounts: [] },
    };
    setProjects([noMountProject]);
    render(AgentSandboxCreate);

    await fireEvent.click(screen.getByRole('button', { name: /Saved template/ }));
    await fireEvent.click(screen.getByRole('option', { name: /My App/ }));

    expect(wizard.draft.selectedFileAccess).toBe('workspace');
  });
});

describe('addons', () => {
  beforeEach(() => {
    vi.mocked(agentsStore).agentInfos = writable<AgentInfo[]>([
      {
        id: 'opencode',
        name: 'OpenCode',
        description: 'Open-source agent.',
        command: 'opencode',
        destinationSkillsFolder: '/home/test/.opencode/skills',
        addonImages: ['ghcr.io/addons/opencode@sha256:1'],
        supportedModelTypes: [{ name: 'anthropic' }],
      },
    ]);
    vi.mocked(addonsStore).addons = writable<Addon[]>([
      {
        id: 'opencode',
        name: 'opencode',
        displayName: 'OpenCode addon',
        publisher: { name: 'kaiden', displayName: 'Kaiden' },
        ociImage: 'ghcr.io/addons/opencode@sha256:1',
        category: 'agents',
      },
      {
        id: 'codex',
        name: 'codex',
        displayName: 'Codex',
        publisher: { name: 'kaiden', displayName: 'Kaiden' },
        ociImage: 'ghcr.io/addons/codex@sha256:9',
        category: 'agents',
      },
      {
        id: 'git',
        name: 'git',
        displayName: 'Git',
        publisher: { name: 'kaiden', displayName: 'Kaiden' },
        ociImage: 'ghcr.io/addons/git@sha256:2',
        category: 'devtools',
        icon: 'data:image/svg+xml;base64,PHN2Zy8+',
      },
      {
        id: 'node-24',
        name: 'node-24',
        displayName: 'Node.js 24',
        publisher: { name: 'kaiden', displayName: 'Kaiden' },
        ociImage: 'ghcr.io/addons/node@sha256:3',
        category: 'runtimes',
      },
    ]);
  });

  async function openAddons(): Promise<void> {
    await selectProject('My repo');
    await fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await fireEvent.click(screen.getByRole('button', { name: /Addons \(\d+ selected\)/ }));
  }

  test('lists catalog addons without agents and shows the agent addon as always included', async () => {
    render(AgentSandboxCreate);
    await openAddons();

    const included = screen.getByTitle('ghcr.io/addons/opencode@sha256:1');
    expect(included).toHaveTextContent('OpenCode addon');
    expect(included).toHaveTextContent('Included');
    expect(screen.queryByRole('button', { name: /OpenCode addon/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Git' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Node.js 24' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Codex' })).not.toBeInTheDocument();
  });

  test('places the addons section between the container image override and the model', async () => {
    render(AgentSandboxCreate);
    await openAddons();

    const imageOverride = screen.getByRole('button', { name: 'Container image override' });
    const addons = screen.getByRole('button', { name: /Addons \(\d+ selected\)/ });
    const model = screen.getByRole('heading', { name: 'Model for sandbox' });
    expect(imageOverride.compareDocumentPosition(addons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(addons.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('shows the addon icon', async () => {
    const { container } = render(AgentSandboxCreate);
    await openAddons();

    await waitFor(() =>
      expect(container.querySelector('img[src="data:image/svg+xml;base64,PHN2Zy8+"]')).toBeInTheDocument(),
    );
  });

  test('shows the image on hover and the category on the card', async () => {
    render(AgentSandboxCreate);
    await openAddons();

    const git = screen.getByRole('button', { name: 'Add Git' });
    expect(git).toHaveAttribute('title', 'ghcr.io/addons/git@sha256:2');
    expect(git).toHaveTextContent('devtools');
  });

  test('clicking a selected card removes the addon', async () => {
    render(AgentSandboxCreate);
    await openAddons();
    await fireEvent.click(screen.getByRole('button', { name: 'Add Git' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Remove Git' }));

    expect(screen.getByRole('button', { name: 'Add Git' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: /Addons \(0 selected\)/ })).toBeInTheDocument();
  });

  test('search and category chips filter the addons', async () => {
    render(AgentSandboxCreate);
    await openAddons();

    await fireEvent.input(screen.getByRole('textbox', { name: 'search addons' }), {
      target: { value: 'nothing-matches' },
    });
    expect(screen.getByTestId('addons-results')).toHaveTextContent('No addons match your search.');

    await fireEvent.input(screen.getByRole('textbox', { name: 'search addons' }), { target: { value: 'node' } });
    expect(screen.queryByRole('button', { name: 'Add Git' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Node.js 24' })).toBeInTheDocument();

    await fireEvent.input(screen.getByRole('textbox', { name: 'search addons' }), { target: { value: '' } });
    await fireEvent.click(screen.getByRole('button', { name: 'devtools' }));
    expect(screen.getByRole('button', { name: 'Add Git' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Node.js 24' })).not.toBeInTheDocument();
  });

  test('creates the sandbox with the images of the added addons', async () => {
    render(AgentSandboxCreate);
    await openAddons();
    await fireEvent.click(screen.getByRole('button', { name: 'Add Git' }));
    expect(screen.getByRole('button', { name: 'Remove Git' })).toHaveTextContent('Added');
    expect(screen.getByRole('button', { name: /Addons \(1 selected\)/ })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Use all defaults and create sandbox' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'opencode', addonImages: ['ghcr.io/addons/git@sha256:2'] }),
    );
  });

  test.each([
    { path: 'create', configExists: false, button: 'Use all defaults and create sandbox' },
    { path: 'start as-is', configExists: true, button: 'Start sandbox as-is' },
  ])('$path skips a selected addon that became an agent', async ({ configExists, button }) => {
    vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(configExists);
    render(AgentSandboxCreate);
    await openAddons();
    await fireEvent.click(screen.getByRole('button', { name: 'Add Git' }));

    vi.mocked(addonsStore).addons.update(addons =>
      addons.map(addon => (addon.id === 'git' ? { ...addon, category: 'agents' } : addon)),
    );
    expect(await screen.findByRole('button', { name: /Addons \(0 selected\)/ })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await fireEvent.click(await screen.findByRole('button', { name: button }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(expect.objectContaining({ addonImages: [] }));
  });

  test('starts the sandbox as-is with the images of the added addons', async () => {
    vi.mocked(window.checkAgentSandboxConfigExists).mockResolvedValue(true);
    render(AgentSandboxCreate);
    await openAddons();
    await fireEvent.click(screen.getByRole('button', { name: 'Add Git' }));

    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Start sandbox as-is' }));

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'opencode', addonImages: ['ghcr.io/addons/git@sha256:2'] }),
    );
  });
});
