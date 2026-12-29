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

import type { Readable, Writable } from 'svelte/store';
import { derived, writable } from 'svelte/store';

import { EventStore } from '/@/stores/event-store';
import type { ProjectInfo } from '/@api/project-info';

export const projectInfos: Writable<readonly ProjectInfo[]> = writable([]);

/** Projects by name, to find the project of a sandbox or detect that it no longer exists. Empty until the first load. */
export const projectsByName: Readable<ReadonlyMap<string, ProjectInfo>> = derived(
  projectInfos,
  $projectInfos => new Map($projectInfos.map(project => [project.name, project])),
);

let readyToUpdate = false;

async function checkForUpdate(eventName: string): Promise<boolean> {
  if ('system-ready' === eventName) {
    readyToUpdate = true;
  }
  return readyToUpdate;
}

const listProjects = (): Promise<readonly ProjectInfo[]> => {
  return window.listProjects();
};

export const projectsEventStore = new EventStore<readonly ProjectInfo[]>(
  'projects',
  projectInfos,
  checkForUpdate,
  ['project-update'],
  ['system-ready'],
  listProjects,
);
projectsEventStore.setup();
