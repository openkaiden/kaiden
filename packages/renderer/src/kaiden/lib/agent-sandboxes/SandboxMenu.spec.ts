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

import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, expect, test, vi } from 'vitest';

import { resetDraft, wizard } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import type { SandboxInfoWithGateway } from '/@/kaiden/stores/openshell-sandboxes';
import { projectInfos } from '/@/kaiden/stores/projects';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import { AGENT_LABEL } from '/@api/openshell-gateway-info';

import SandboxMenu from './SandboxMenu.svelte';

vi.mock(import('/@/navigation'));

const sandbox: SandboxInfoWithGateway = {
  id: 'sandbox-1',
  name: 'api-1',
  phase: 'Ready',
  gatewayName: 'kaiden',
  project: 'api',
  template: 'feature',
  labels: { [AGENT_LABEL]: 'claude' },
};

beforeEach(() => {
  vi.resetAllMocks();
  resetDraft();
  projectInfos.set([{ name: 'api', displayName: 'My API', path: '/code/api' }]);
  sandboxTemplateInfos.set([
    {
      id: 'feature',
      name: 'Feature work',
      folder: '/code/api',
      skills: [],
      mcpServers: [],
      knowledges: [],
      secrets: [],
      filesystem: { mode: 'workspace', mounts: [] },
      network: { mode: 'deny' },
    },
  ]);
});

test('opens the wizard to add the setup of the sandbox to the Start button', async () => {
  render(SandboxMenu, { sandbox });

  await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  await fireEvent.click(screen.getByTitle('Add to the Start button…'));

  expect(wizard.draft).toMatchObject({
    projectName: 'api',
    selectedProjectId: 'feature',
    preselectedAgent: 'claude',
    addToStartButton: true,
  });
  expect(handleNavigation).toHaveBeenCalledWith({ page: NavigationPage.AGENT_SANDBOX_CREATE });
});

test.each([
  { description: 'has no project', change: { project: undefined } },
  { description: 'has a project that no longer exists', change: { project: 'removed' } },
  { description: 'has no template', change: { template: undefined } },
  { description: 'has a template that no longer exists', change: { template: 'removed' } },
])('is hidden when the sandbox $description', ({ change }) => {
  render(SandboxMenu, { sandbox: { ...sandbox, ...change } });

  expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
});
