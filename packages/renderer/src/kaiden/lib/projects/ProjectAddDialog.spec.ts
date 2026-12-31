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

import { fireEvent, render, type RenderResult, screen } from '@testing-library/svelte';
import { toast } from '@zerodevx/svelte-toast';
import { beforeEach, expect, test, vi } from 'vitest';

import { projectInfos } from '/@/kaiden/stores/projects';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { ProjectFolderAnalysis, ProjectInfo } from '/@api/project-info';

import ProjectAddDialog from './ProjectAddDialog.svelte';

vi.mock(import('@zerodevx/svelte-toast'));
vi.mock(import('/@/navigation'));

const api: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };
const onclose = vi.fn();
let dialog: RenderResult<typeof ProjectAddDialog>;

function analysisOf(path: string): ProjectFolderAnalysis {
  return { path, project: path === api.path ? api : undefined };
}

/** Types a folder and waits for its analysis to start. */
async function enterFolder(folder: string): Promise<void> {
  await fireEvent.input(screen.getByLabelText('Folder'), { target: { value: folder } });
  await vi.advanceTimersByTimeAsync(1_000);
}

async function editName(name: string): Promise<void> {
  await fireEvent.click(screen.getByRole('link', { name: 'Edit the name' }));
  await fireEvent.input(screen.getByLabelText('Name'), { target: { value: name } });
}

function expectSuggestedName(name: string): void {
  expect(screen.getByText(/^Appears in the sidebar as/)).toHaveTextContent(`Appears in the sidebar as ${name}`);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  projectInfos.set([api]);
  vi.mocked(window.analyzeProjectFolder).mockImplementation(async path => analysisOf(path));
  dialog = render(ProjectAddDialog, { onclose });
});

test('adds the project, then closes and opens it', async () => {
  const web: ProjectInfo = { name: 'web', displayName: 'web', path: '/home/me/web' };
  vi.mocked(window.analyzeProjectFolder).mockResolvedValue(analysisOf('/home/me/web'));
  vi.mocked(window.createProject).mockResolvedValue(web);
  await enterFolder('~/web');
  expectSuggestedName('web');

  await fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await vi.advanceTimersByTimeAsync(1_000);

  expect(window.analyzeProjectFolder).toHaveBeenCalledExactlyOnceWith('~/web');
  expect(window.createProject).toHaveBeenCalledExactlyOnceWith({ name: 'web', path: '/home/me/web' });
  expect(onclose).toHaveBeenCalledOnce();
  expect(handleNavigation).toHaveBeenCalledWith({ page: NavigationPage.PROJECT_DETAILS, parameters: { name: 'web' } });
  expect(toast.push).toHaveBeenCalledWith('Added <b>web</b> to your projects');
});

test('uses the folder selected in the folder picker', async () => {
  vi.mocked(window.openDialog).mockResolvedValue(['/code/web']);

  await fireEvent.click(screen.getByRole('button', { name: 'Browse...' }));
  await vi.advanceTimersByTimeAsync(1_000);

  expect(screen.getByLabelText('Folder')).toHaveValue('/code/web');
  expectSuggestedName('web');
});

test('keeps the folder when the folder picker is cancelled', async () => {
  vi.mocked(window.openDialog).mockResolvedValue(undefined);
  await enterFolder('/code/web');

  await fireEvent.click(screen.getByRole('button', { name: 'Browse...' }));
  await vi.advanceTimersByTimeAsync(1_000);

  expect(screen.getByLabelText('Folder')).toHaveValue('/code/web');
  expectSuggestedName('web');
});

test('shows why the folder picker failed', async () => {
  vi.mocked(window.openDialog).mockRejectedValue(new Error('No window available'));

  await fireEvent.click(screen.getByRole('button', { name: 'Browse...' }));
  await vi.advanceTimersByTimeAsync(1_000);

  expect(screen.getByRole('alert')).toHaveTextContent('No window available');
});

test('has the focus on the folder, then on the name when it is edited', async () => {
  expect(screen.getByLabelText('Folder')).toHaveFocus();
  await enterFolder('/code/web');
  expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();

  await editName('my-web');
  expect(screen.getByLabelText('Name')).toHaveFocus();

  screen.getByLabelText('Folder').focus();
  await enterFolder('/code/other');
  expect(screen.getByLabelText('Name')).toHaveValue('my-web');
  expect(screen.getByLabelText('Folder')).toHaveFocus();
});

test('asks for a name when the folder does not give a valid one', async () => {
  await enterFolder('/code/___');

  expect(screen.getByLabelText('Name')).toHaveValue('');
  expect(screen.getByLabelText('Folder')).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Add project' })).toBeDisabled();
});

test('adds the project with Enter only once it is valid', async () => {
  vi.mocked(window.createProject).mockResolvedValue({ name: 'web', displayName: 'web', path: '/code/web' });
  await fireEvent.keyPress(screen.getByLabelText('Folder'), { key: 'Enter' });
  await enterFolder('/code/api');
  await fireEvent.keyPress(screen.getByLabelText('Folder'), { key: 'Enter' });
  expect(window.createProject).not.toHaveBeenCalled();

  await enterFolder('/code/web');
  await fireEvent.keyPress(screen.getByLabelText('Folder'), { key: 'Enter' });

  expect(window.createProject).toHaveBeenCalledExactlyOnceWith({ name: 'web', path: '/code/web' });
});

test('does not open the project when the dialog was closed in the meantime', async () => {
  const creation = Promise.withResolvers<ProjectInfo>();
  vi.mocked(window.createProject).mockReturnValue(creation.promise);
  await enterFolder('/code/web');
  await fireEvent.click(screen.getByRole('button', { name: 'Add project' }));

  dialog.unmount();
  creation.resolve({ name: 'web', displayName: 'web', path: '/code/web' });
  await vi.advanceTimersByTimeAsync(1_000);

  expect(toast.push).toHaveBeenCalledWith('Added <b>web</b> to your projects');
  expect(handleNavigation).not.toHaveBeenCalled();
  expect(onclose).not.toHaveBeenCalled();
});

test('offers to open the project that already uses the folder', async () => {
  await enterFolder('/code/api');

  expect(screen.getByRole('status')).toHaveTextContent('My API is already one of your projects');
  expect(screen.getByRole('button', { name: 'Add project' })).toBeDisabled();

  await fireEvent.click(screen.getByRole('link', { name: 'Open it' }));

  expect(onclose).toHaveBeenCalledOnce();
  expect(handleNavigation).toHaveBeenCalledWith({ page: NavigationPage.PROJECT_DETAILS, parameters: { name: 'api' } });
  expect(window.createProject).not.toHaveBeenCalled();
});

test('gives the project to onselect instead of opening it', async () => {
  const onselect = vi.fn();
  await dialog.rerender({ onselect });
  await enterFolder('/code/api');

  await fireEvent.click(screen.getByRole('link', { name: 'Use it' }));

  expect(onclose).toHaveBeenCalledOnce();
  expect(onselect).toHaveBeenCalledExactlyOnceWith(api);
  expect(handleNavigation).not.toHaveBeenCalled();
});

test('suggests an available name until the user edits it', async () => {
  await enterFolder('/other/api');
  expectSuggestedName('api-2');

  await enterFolder('/code/web');
  expectSuggestedName('web');

  await editName('my-web');
  await enterFolder('/code/other');
  expectSuggestedName('my-web');
});

test.each([
  { name: '', error: 'Invalid project name: use lowercase letters and digits, separated by single hyphens' },
  { name: 'My Web', error: 'Invalid project name: use lowercase letters and digits, separated by single hyphens' },
  { name: 'api', error: 'Project "api" already exists' },
])('refuses the name "$name"', async ({ name, error }) => {
  await enterFolder('/code/web');

  await editName(name);

  expect(screen.getByRole('alert')).toHaveTextContent(error);
  expect(screen.getByRole('button', { name: 'Add project' })).toBeDisabled();
});

test.each([
  { git: { gitRepository: 'https://github.com/acme/web.git' }, expected: 'git remote github.com/acme/web' },
  { git: {}, expected: 'Folder found' },
])('shows what was found: $expected', async ({ git, expected }) => {
  vi.mocked(window.analyzeProjectFolder).mockResolvedValue({ ...analysisOf('/code/web'), ...git });

  await enterFolder('/code/web');

  expect(screen.getByRole('status').textContent?.trim()).toBe(expected);
});

test('ignores the analysis of a previous folder', async () => {
  const first = Promise.withResolvers<ProjectFolderAnalysis>();
  vi.mocked(window.analyzeProjectFolder).mockReturnValueOnce(first.promise);
  await enterFolder('/code/first');
  await enterFolder('/code/second');

  first.resolve(analysisOf('/code/first'));
  await vi.advanceTimersByTimeAsync(1_000);

  expectSuggestedName('second');
});

test('ignores an older analysis of the same folder', async () => {
  const first = Promise.withResolvers<ProjectFolderAnalysis>();
  vi.mocked(window.analyzeProjectFolder).mockReturnValueOnce(first.promise);
  await enterFolder('/code/web');
  await enterFolder('/code/other');
  vi.mocked(window.analyzeProjectFolder).mockResolvedValue({ ...analysisOf('/code/web'), gitBranch: 'new' });
  await enterFolder('/code/web');

  first.resolve({ ...analysisOf('/code/web'), gitBranch: 'old' });
  await vi.advanceTimersByTimeAsync(1_000);

  expect(screen.getByRole('status')).toHaveTextContent('git branch new');
});

test('shows why the folder cannot be used', async () => {
  vi.mocked(window.analyzeProjectFolder).mockRejectedValue(new Error('Project path does not exist'));

  await enterFolder('/nope');

  expect(screen.getByRole('alert')).toHaveTextContent('Project path does not exist');
  expect(screen.getByRole('button', { name: 'Add project' })).toBeDisabled();
});

test('stays open and shows the error when the project cannot be created', async () => {
  vi.mocked(window.createProject).mockRejectedValue(new Error('Project path cannot be a network path'));
  await enterFolder('/code/web');

  await fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
  await vi.advanceTimersByTimeAsync(1_000);

  expect(screen.getByRole('alert')).toHaveTextContent('Project path cannot be a network path');
  expect(screen.getByRole('button', { name: 'Add project' })).toBeEnabled();
  expect(onclose).not.toHaveBeenCalled();
  expect(toast.push).not.toHaveBeenCalled();
});

test('closes without adding anything on Cancel', async () => {
  await enterFolder('/code/web');

  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  expect(onclose).toHaveBeenCalledOnce();
  expect(window.createProject).not.toHaveBeenCalled();
});
