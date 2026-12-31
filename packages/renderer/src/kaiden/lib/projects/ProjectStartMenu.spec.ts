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

import { wizard } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { agentInfos } from '/@/kaiden/stores/agents';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { ProjectInfo, ProjectStartShortcut } from '/@api/project-info';

import ProjectStartMenu from './ProjectStartMenu.svelte';
import { getStartShortcutLabel, startShortcut } from './start-shortcuts';

vi.mock(import('/@/navigation'));
vi.mock(import('./start-shortcuts'));

const feature: ProjectStartShortcut = { id: '1', template: 'feature', agent: 'claude', model: 'anthropic::sonnet::' };
const deleted: ProjectStartShortcut = { ...feature, id: '2', template: 'deleted', agent: 'uninstalled' };
const project: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };

/** Item of the menu, which jsdom cannot open. */
function getItem(name: string): HTMLElement {
  return screen.getByRole('button', { name, hidden: true });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getStartShortcutLabel).mockImplementation(({ template }) => `Label of ${template}`);
  agentInfos.set([
    { id: 'claude', name: 'Claude Code', description: '', command: 'claude', destinationSkillsFolder: '' },
  ]);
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

test('the "+" button opens the menu of the project', () => {
  render(ProjectStartMenu, { project });

  const menu = screen.getByLabelText('Start in My API');
  expect(menu).toHaveAttribute('popover', 'auto');
  expect(screen.getByRole('button', { name: 'Start a sandbox in My API' })).toHaveAttribute('popovertarget', menu.id);
});

test('lists the shortcuts with their agent and starts the selected one', async () => {
  const withShortcuts: ProjectInfo = { ...project, startShortcuts: [feature] };
  render(ProjectStartMenu, { project: withShortcuts });

  expect(screen.queryByText('Nothing on the Start button yet.')).not.toBeInTheDocument();
  await fireEvent.click(getItem('Label of feature Claude Code'));

  expect(startShortcut).toHaveBeenCalledWith(withShortcuts, feature);
});

test('disables a shortcut whose template no longer exists', () => {
  render(ProjectStartMenu, { project: { ...project, startShortcuts: [feature, deleted] } });

  expect(getItem('Label of feature Claude Code')).toBeEnabled();
  const item = getItem('Label of deleted uninstalled');
  expect(item).toBeDisabled();
  expect(item).toHaveAttribute('title', 'This sandbox template no longer exists');
});

test.each([undefined, []])('without a shortcut (%s), only offers a new sandbox', async startShortcuts => {
  render(ProjectStartMenu, { project: { ...project, startShortcuts } });
  expect(screen.getByText('Nothing on the Start button yet.')).toBeInTheDocument();

  await fireEvent.click(getItem('New sandbox…'));

  expect(wizard.draft.projectName).toBe('api');
  expect(handleNavigation).toHaveBeenCalledWith({ page: NavigationPage.AGENT_SANDBOX_CREATE });
});
