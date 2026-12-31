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

import { projectInfos } from '/@/kaiden/stores/projects';

import ProjectsNavigation from './ProjectsNavigation.svelte';

beforeEach(() => {
  vi.resetAllMocks();
  projectInfos.set([
    { name: 'api', displayName: 'My API', path: '/code/api' },
    { name: 'api-2', displayName: 'Other API', path: '/other/api' },
  ]);
});

test('links to each project and marks the open one', () => {
  render(ProjectsNavigation, { url: '/projects/api-2' });

  const api = screen.getByRole('link', { name: 'My API' });
  expect(api).toHaveAttribute('href', '/projects/api');
  expect(api).not.toHaveAttribute('aria-current');
  expect(screen.getByRole('link', { name: 'Other API' })).toHaveAttribute('aria-current', 'page');
});

test('each project has its own start menu', () => {
  render(ProjectsNavigation, { url: '/' });

  expect(screen.getByRole('button', { name: 'Start a sandbox in My API' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Start a sandbox in Other API' })).toBeInTheDocument();
});

test('opens and closes the dialog to add a project, even without any project', async () => {
  projectInfos.set([]);
  render(ProjectsNavigation, { url: '/' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Add a project' }));
  expect(screen.getByRole('dialog', { name: 'Add a project' })).toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});
