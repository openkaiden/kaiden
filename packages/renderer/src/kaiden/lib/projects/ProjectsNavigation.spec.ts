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

import { acpSessions } from '/@/kaiden/stores/acp-sessions.svelte';
import { agentInfos } from '/@/kaiden/stores/agents';
import { openshellSandboxes } from '/@/kaiden/stores/openshell-sandboxes';
import { projectInfos } from '/@/kaiden/stores/projects';
import type { AcpSessionInfo } from '/@api/acp-session-info';
import { AGENT_LABEL, type SandboxInfo } from '/@api/openshell-gateway-info';

import ProjectsNavigation from './ProjectsNavigation.svelte';

const fix: SandboxInfo = {
  id: 'id-fix',
  name: 'api-fix',
  phase: 'Ready',
  project: 'api',
  labels: { [AGENT_LABEL]: 'claude' },
  created_at: '2026-01-01T00:00:00Z',
};
const waitingSession: AcpSessionInfo = {
  id: 'session',
  sandboxName: 'api-fix',
  sandboxId: 'id-fix',
  prompt: '',
  status: 'waiting_input',
  createdAt: 0,
  updatedAt: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  acpSessions.set([]);
  agentInfos.set([
    {
      id: 'claude',
      name: 'Claude Code',
      description: '',
      command: 'claude',
      destinationSkillsFolder: '',
      icon: { icon: 'data:image/png;base64,AA==' },
    },
  ]);
  openshellSandboxes.set([
    {
      gateway: { name: 'local', endpoint: 'http://localhost', active: true, canStop: false, canStart: false },
      sandboxes: [fix],
    },
  ]);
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

test('opens and closes the dialog to add a project, even without any project', async () => {
  projectInfos.set([]);
  render(ProjectsNavigation, { url: '/' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Add a project' }));
  expect(screen.getByRole('dialog', { name: 'Add a project' })).toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

test('shows the sandboxes of a project with their state, agent and age', () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2026-01-03T00:00:00Z') });
  render(ProjectsNavigation, { url: '/agent-sandboxes/id-fix/overview' });

  const link = screen.getByRole('link', { name: /^fix Ready/ });
  expect(link).toHaveAttribute('href', '/agent-sandboxes/id-fix/overview');
  expect(link).toHaveAttribute('aria-current', 'page');
  expect(link).toHaveTextContent('2 days');
  expect(screen.getByAltText('Claude Code')).toBeInTheDocument();
});

test('collapses and expands a project, and remembers it', async () => {
  const { unmount } = render(ProjectsNavigation, { url: '/' });
  const toggle = screen.getByRole('button', { name: 'Sandboxes of My API' });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');

  await fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('link', { name: /^fix/ })).not.toBeInTheDocument();

  unmount();
  render(ProjectsNavigation, { url: '/' });
  expect(screen.queryByRole('link', { name: /^fix/ })).not.toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Sandboxes of My API' }));
  expect(screen.getByRole('link', { name: /^fix/ })).toBeInTheDocument();
});

test('shows that a sandbox needs input, on the project only when it is collapsed', async () => {
  acpSessions.set([waitingSession]);
  render(ProjectsNavigation, { url: '/' });
  expect(screen.getByRole('link', { name: /^fix Needs input/ })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'My API' })).toBeInTheDocument();

  await fireEvent.click(screen.getByRole('button', { name: 'Sandboxes of My API' }));

  expect(screen.getByRole('link', { name: 'My API A sandbox needs input' })).toBeInTheDocument();
});

test('has no collapse button for a project without sandboxes', () => {
  render(ProjectsNavigation, { url: '/' });

  expect(screen.queryByRole('button', { name: 'Sandboxes of Other API' })).not.toBeInTheDocument();
});
