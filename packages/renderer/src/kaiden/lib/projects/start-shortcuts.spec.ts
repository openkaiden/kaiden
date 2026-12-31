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

import { beforeEach, describe, expect, test, vi } from 'vitest';

import { resetDraft, wizard } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { disabledModels } from '/@/kaiden/stores/model-catalog';
import { catalogModelsData } from '/@/kaiden/stores/models';
import { openshellGateways } from '/@/kaiden/stores/openshell-gateways';
import { openshellSandboxes } from '/@/kaiden/stores/openshell-sandboxes';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import type { CatalogModelInfo } from '/@api/model-registry-info';
import { NavigationPage } from '/@api/navigation-page';
import type { GatewayInfo } from '/@api/openshell-gateway-info';
import type { ProjectInfo, ProjectStartShortcut } from '/@api/project-info';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import { getStartShortcutLabel, startShortcut } from './start-shortcuts';

vi.mock(import('/@/navigation'));

const template: SandboxTemplateInfo = {
  id: 'feature',
  name: 'Feature work',
  folder: '/code/api',
  skills: [],
  mcpServers: [],
  knowledges: [],
  secrets: [],
  filesystem: { mode: 'workspace', mounts: [] },
  network: { mode: 'deny' },
};
const shortcut: ProjectStartShortcut = { id: '1', template: 'feature', agent: 'claude', model: 'anthropic::sonnet::' };

test.each([
  { description: 'the name of its template', templates: [template], label: 'Feature work' },
  { description: 'the new name of a renamed template', templates: [{ ...template, name: 'New' }], label: 'New' },
  { description: 'the id of a deleted template', templates: [{ ...template, id: 'other' }], label: 'feature' },
])('labels a shortcut with $description', ({ templates, label }) => {
  expect(getStartShortcutLabel(shortcut, templates)).toBe(label);
});

describe('startShortcut', () => {
  const project: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api', startShortcuts: [shortcut] };
  const gateway: GatewayInfo = {
    name: 'kaiden',
    endpoint: 'http://localhost:1',
    active: true,
    canStart: false,
    canStop: false,
    gatewayState: { reachable: true, health: 'healthy', compatible: true },
  };
  const model: CatalogModelInfo = {
    providerId: 'provider',
    providerName: 'Provider',
    connectionId: 'cloud',
    connectionName: 'Cloud',
    connectionStatus: 'started',
    type: 'cloud',
    llmMetadata: { name: 'anthropic' },
    label: 'sonnet',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    console.error = vi.fn();
    sandboxTemplateInfos.set([template]);
    openshellGateways.set([gateway]);
    openshellSandboxes.set([]);
    catalogModelsData.set([model]);
    disabledModels.set(new Set());
    resetDraft();
  });

  test('creates a sandbox with the setup of the shortcut and shows the sandboxes', async () => {
    openshellSandboxes.set([
      { gateway, sandboxes: [{ id: '1', name: 'api-feature-work-1', phase: 'Ready' }] },
      { gateway: { ...gateway, name: 'other' }, sandboxes: [{ id: '2', name: 'api-feature-work-2', phase: 'Ready' }] },
    ]);
    vi.mocked(window.getConfigurationValue).mockResolvedValue({
      defaultAgentSettings: { claude: { workspaceConfiguration: { environment: [{ name: 'A', value: 'b' }] } } },
    });
    wizard.draft.sessionName = 'in-progress';

    await startShortcut(project, shortcut);

    expect(window.createAgentSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        project: 'api',
        name: 'api-feature-work-2',
        template: 'feature',
        agent: 'claude',
        model: 'anthropic::sonnet::',
        gateway: 'kaiden',
        sandboxConfiguration: { environment: [{ name: 'A', value: 'b' }] },
      }),
    );
    expect(handleNavigation).toHaveBeenCalledWith({ page: NavigationPage.AGENT_SANDBOXES });
    expect(window.showMessageBox).not.toHaveBeenCalled();
    expect(wizard.draft.sessionName).toBe('in-progress');
  });

  test.each([
    {
      reason: 'template no longer exists',
      setup: (): void => sandboxTemplateInfos.set([]),
      message: 'The sandbox template "feature" no longer exists',
    },
    {
      reason: 'model is missing',
      setup: (): void => catalogModelsData.set([]),
      message: 'The model "sonnet" is not available',
    },
    {
      reason: 'model is disabled',
      setup: (): void => disabledModels.set(new Set(['provider::sonnet'])),
      message: 'The model "sonnet" is not available',
    },
    { reason: 'gateway is missing', setup: (): void => openshellGateways.set([]), message: 'No gateway is active' },
  ])('reports the error without creating a sandbox when the $reason', async ({ setup, message }) => {
    setup();

    await startShortcut(project, shortcut);

    expect(window.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining(message) }),
    );
    expect(window.createAgentSandbox).not.toHaveBeenCalled();
    expect(handleNavigation).not.toHaveBeenCalled();
  });

  test('reports a failed creation', async () => {
    vi.mocked(window.createAgentSandbox).mockRejectedValue(new Error('creation failed'));

    await startShortcut(project, shortcut);

    expect(window.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Error while creating sandbox: creation failed' }),
    );
  });
});
