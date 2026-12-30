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
import { beforeEach, expect, test, vi } from 'vitest';

import { EventStore } from '/@/stores/event-store';
import type { ProjectInfo } from '/@api/project-info';

import { projectInfos, projectsByName, projectsEventStore } from './projects';

vi.mock(import('/@/stores/event-store'));

// read before the mocks are reset: the event store is created when the module is imported
const [, store, checkForUpdate, windowEvents, windowListeners, listProjects] = vi.mocked(EventStore).mock.calls[0];
const setupCalls = vi.mocked(projectsEventStore.setup).mock.calls.length;

const api: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };
const web: ProjectInfo = { name: 'web', displayName: 'Web', path: '/code/web' };

beforeEach(() => {
  vi.resetAllMocks();
  projectInfos.set([]);
});

test('loads on system-ready and refreshes on project-update', async () => {
  expect(setupCalls).toBe(1);
  expect(windowListeners).toEqual(['system-ready']);
  expect(windowEvents).toEqual(['project-update']);
  expect(await checkForUpdate('system-ready')).toBe(true);
  expect(await checkForUpdate('project-update')).toBe(true);
});

test('fills projectInfos with the projects of the main process', async () => {
  vi.mocked(window.listProjects).mockResolvedValue([api, web]);

  expect(store).toBe(projectInfos);
  expect(await listProjects()).toEqual([api, web]);
});

test('looks up a project by name', () => {
  projectInfos.set([api, web]);

  expect(get(projectsByName).get('web')).toEqual(web);
  expect(get(projectsByName).get('unknown')).toBeUndefined();
});

test('no longer finds a removed project', () => {
  projectInfos.set([api, web]);
  projectInfos.set([api]);

  expect(get(projectsByName).get('web')).toBeUndefined();
  expect(get(projectsByName).get('api')).toEqual(api);
});
