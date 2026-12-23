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

import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { writable } from 'svelte/store';
import { router } from 'tinro';
import { beforeEach, expect, test, vi } from 'vitest';

import { initializeDraftFromProject } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import TemplateDetails from './TemplateDetails.svelte';

vi.mock(import('tinro'));
vi.mock(import('/@/navigation'));
vi.mock(import('/@/kaiden/stores/agent-workspace-create-draft.svelte'));

const routerStore = writable({
  path: '/templates/my-project/overview',
  url: '/templates/my-project/overview',
  from: '/',
  query: {} as Record<string, string>,
  hash: '',
});

const sampleTemplate: SandboxTemplateInfo = {
  id: 'my-template',
  name: 'My Template',
  folder: '/home/user/project',
  skills: ['skill-a'],
  mcpServers: ['mcp-1'],
  knowledges: ['kb-1'],
  secrets: ['secret-a'],
  filesystem: { mode: 'allow', mounts: [] },
  network: { mode: 'deny' },
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(router).subscribe.mockImplementation(routerStore.subscribe);
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 1 });
  vi.mocked(window.removeSandboxTemplate).mockResolvedValue(undefined);
  sandboxTemplateInfos.set([sampleTemplate]);
});

test('Expect page title to use template name', () => {
  render(TemplateDetails, { templateId: 'my-template' });

  expect(screen.getByText('My Template')).toBeInTheDocument();
});

test('Expect remove button is rendered', () => {
  render(TemplateDetails, { templateId: 'my-template' });

  expect(screen.getByRole('button', { name: 'Remove Template' })).toBeInTheDocument();
});

test('create sandbox initializes the displayed template before navigating', async () => {
  render(TemplateDetails, { templateId: sampleTemplate.id });

  await fireEvent.click(screen.getByRole('button', { name: 'Create sandbox' }));

  expect(initializeDraftFromProject).toHaveBeenCalledExactlyOnceWith(sampleTemplate);
  expect(initializeDraftFromProject).toHaveBeenCalledBefore(vi.mocked(handleNavigation));
  expect(handleNavigation).toHaveBeenCalledExactlyOnceWith({
    page: NavigationPage.AGENT_WORKSPACE_CREATE,
  });
});

test('create sandbox action is hidden when the template is missing', () => {
  sandboxTemplateInfos.set([]);
  render(TemplateDetails, { templateId: 'missing-template' });

  expect(screen.queryByRole('button', { name: 'Create sandbox' })).not.toBeInTheDocument();
});

test('Expect confirmation dialog shown when remove button clicked', async () => {
  render(TemplateDetails, { templateId: 'my-template' });

  const removeButton = screen.getByRole('button', { name: 'Remove Template' });
  await fireEvent.click(removeButton);

  expect(window.showMessageBox).toHaveBeenCalledOnce();
});

test('Expect template removed and navigated to list when user confirms', async () => {
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 0 });

  render(TemplateDetails, { templateId: 'my-template' });

  const removeButton = screen.getByRole('button', { name: 'Remove Template' });
  await fireEvent.click(removeButton);

  await waitFor(() => {
    expect(window.removeSandboxTemplate).toHaveBeenCalledWith('my-template');
  });

  expect(router.goto).toHaveBeenCalledWith('/templates');
});

test('Expect template not removed when user cancels', async () => {
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 1 });

  render(TemplateDetails, { templateId: 'my-template' });

  const removeButton = screen.getByRole('button', { name: 'Remove Template' });
  await fireEvent.click(removeButton);

  expect(window.removeSandboxTemplate).not.toHaveBeenCalled();
  expect(router.goto).not.toHaveBeenCalled();
});

test('Expect empty title when template not found', () => {
  sandboxTemplateInfos.set([]);

  render(TemplateDetails, { templateId: 'missing-template' });

  expect(screen.queryByText('My Template')).not.toBeInTheDocument();
});

test('Expect empty state when template not found', () => {
  sandboxTemplateInfos.set([]);

  render(TemplateDetails, { templateId: 'missing-template' });

  expect(screen.getByText('Template not found')).toBeInTheDocument();
});
