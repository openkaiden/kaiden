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

import { beforeEach, expect, test, vi } from 'vitest';

import type { SandboxInfoWithGateway } from '/@/kaiden/stores/openshell-sandboxes';
import type { AcpSessionInfo, AcpSessionStatus } from '/@api/acp-session-info';
import { AGENT_LABEL } from '/@api/openshell-gateway-info';
import type { ProjectInfo } from '/@api/project-info';

import { buildProjectTree, loadCollapsedProjects, saveCollapsedProjects } from './project-tree';

const api: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };
const web: ProjectInfo = { name: 'web', displayName: 'Web', path: '/code/web' };

function sandbox(name: string, options: Partial<SandboxInfoWithGateway> = {}): SandboxInfoWithGateway {
  return { id: `id-${name}`, name, phase: 'Ready', gatewayName: 'local', project: 'api', ...options };
}

function session(sandboxId: string | undefined, status: AcpSessionStatus): AcpSessionInfo {
  return { id: 'session', sandboxName: 'any', sandboxId, prompt: '', status, createdAt: 0, updatedAt: 0 };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});

test('groups sandboxes by project and leaves out the ones of no known project', () => {
  const tree = buildProjectTree(
    [api, web],
    [sandbox('api-fix'), sandbox('other', { project: undefined }), sandbox('gone', { project: 'removed' })],
    [],
  );

  expect(tree.map(node => [node.project.name, node.sandboxes.map(({ name }) => name)])).toEqual([
    ['api', ['api-fix']],
    ['web', []],
  ]);
});

test('sorts by attention, then running, then the others, and by name', () => {
  const [node] = buildProjectTree(
    [api],
    [
      sandbox('z-stopped', { phase: 'Stopped' }),
      sandbox('failed', { phase: 'Error' }),
      sandbox('b-running'),
      sandbox('a-running'),
      sandbox('waiting'),
    ],
    [session('id-waiting', 'waiting_input'), session('id-b-running', 'running')],
  );

  expect(node?.sandboxes.map(({ name, state, stateLabel }) => [name, state, stateLabel])).toEqual([
    ['waiting', 'attention', 'Needs input'],
    ['a-running', 'running', 'Ready'],
    ['b-running', 'running', 'Ready'],
    ['failed', 'error', 'Error'],
    ['z-stopped', 'stopped', 'Stopped'],
  ]);
  expect(node?.needsAttention).toBe(true);
});

test('does not need attention when the waiting session has no sandbox', () => {
  const [node] = buildProjectTree([api], [sandbox('api-fix')], [session(undefined, 'waiting_input')]);

  expect(node?.needsAttention).toBe(false);
});

test.each([
  { name: 'api-fix-login', expected: 'fix-login' },
  { name: 'api', expected: 'api' },
  { name: 'api-', expected: 'api-' },
  { name: 'apis-fix', expected: 'apis-fix' },
])('shortens "$name" to "$expected"', ({ name, expected }) => {
  const [node] = buildProjectTree([api], [sandbox(name)], []);

  expect(node?.sandboxes[0]?.shortName).toBe(expected);
});

test('gives the agent and creation date of a sandbox', () => {
  const [node] = buildProjectTree(
    [api],
    [sandbox('api-fix', { labels: { [AGENT_LABEL]: 'claude' }, created_at: '2026-01-01T00:00:00Z' })],
    [],
  );

  expect(node?.sandboxes[0]).toMatchObject({ agentId: 'claude', createdAt: '2026-01-01T00:00:00Z' });
});

test('saves the collapsed projects', () => {
  expect(loadCollapsedProjects()).toEqual([]);

  saveCollapsedProjects(['api']);

  expect(loadCollapsedProjects()).toEqual(['api']);
});

test.each(['not json', '{}', 'null', '[1]'])('ignores unusable saved data: %s', data => {
  localStorage.setItem('collapsed-projects', data);

  expect(loadCollapsedProjects()).toEqual([]);
});
