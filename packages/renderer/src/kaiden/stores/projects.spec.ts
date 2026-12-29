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
import { assert, beforeEach, expect, test, vi } from 'vitest';

import { allEventStoresInfo } from '/@/stores/event-store-manager';
import type { ProjectInfo } from '/@api/project-info';

import { projectInfos, projectsByName, projectsEventStore } from './projects';

const api: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };
const web: ProjectInfo = { name: 'web', displayName: 'Web', path: '/code/web' };

function sendProjectUpdate(): void {
  const listener = vi.mocked(window.events.receive).mock.calls.find(([channel]) => channel === 'project-update')?.[1];
  assert(listener);
  listener();
}

async function loadProjects(projects: ProjectInfo[]): Promise<void> {
  vi.mocked(window.listProjects).mockResolvedValue(projects);
  window.dispatchEvent(new Event('system-ready'));
  await vi.waitFor(() => expect(get(projectInfos)).toEqual(projects));
}

beforeEach(() => {
  vi.resetAllMocks();
  // not a method, so not mocked by the shared setup
  Object.defineProperty(window, 'events', { value: { receive: vi.fn() }, configurable: true });
  projectInfos.set([]);
  // window.events did not exist yet when the store was imported
  projectsEventStore.setup();
});

// keep this test first: once the system is ready, the store stays ready
test('loads the projects only once the system is ready', async () => {
  vi.mocked(window.listProjects).mockResolvedValue([api, web]);

  sendProjectUpdate();

  // the skipped event is recorded once it has been handled
  await vi.waitFor(() => {
    const info = get(allEventStoresInfo).find(({ name }) => name === 'projects');
    expect(info?.bufferEvents).toEqual([expect.objectContaining({ name: 'project-update', skipped: true })]);
  });
  expect(window.listProjects).not.toHaveBeenCalled();
  expect(get(projectInfos)).toEqual([]);

  window.dispatchEvent(new Event('system-ready'));

  await vi.waitFor(() => expect(get(projectInfos)).toEqual([api, web]));
});

test('refreshes the projects on project-update', async () => {
  await loadProjects([api]);
  vi.mocked(window.listProjects).mockResolvedValue([api, web]);

  sendProjectUpdate();

  await vi.waitFor(() => expect(get(projectInfos)).toEqual([api, web]));
});

test('looks up a project by name', async () => {
  await loadProjects([api, web]);

  expect(get(projectsByName).get('web')).toEqual(web);
  expect(get(projectsByName).get('unknown')).toBeUndefined();
});

test('no longer finds a removed project', async () => {
  await loadProjects([api, web]);
  vi.mocked(window.listProjects).mockResolvedValue([api]);

  sendProjectUpdate();

  await vi.waitFor(() => expect(get(projectsByName).get('web')).toBeUndefined());
  expect(get(projectsByName).get('api')).toEqual(api);
});
