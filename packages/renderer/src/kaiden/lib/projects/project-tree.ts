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

import { getAgentId, getReferenceTime, isSandboxReady } from '/@/kaiden/lib/agent-sandboxes/sandbox-utils';
import type { SandboxInfoWithGateway } from '/@/kaiden/stores/openshell-sandboxes';
import type { AcpSessionInfo } from '/@api/acp-session-info';
import type { ProjectInfo } from '/@api/project-info';

const COLLAPSED_PROJECTS_KEY = 'collapsed-projects';

export type ProjectSandboxState = 'attention' | 'running' | 'error' | 'stopped';

export interface ProjectSandbox {
  id: string;
  name: string;
  /** Name without the name of the project. */
  shortName: string;
  state: ProjectSandboxState;
  /** State shown to the user. */
  stateLabel: string;
  agentId?: string;
  createdAt?: string;
}

export interface ProjectNode {
  project: ProjectInfo;
  sandboxes: ProjectSandbox[];
  needsAttention: boolean;
}

const STATE_ORDER: Record<ProjectSandboxState, number> = { attention: 0, running: 1, error: 2, stopped: 2 };

function getSandboxState(
  sandbox: SandboxInfoWithGateway,
  waitingSandboxIds: ReadonlySet<string | undefined>,
): ProjectSandboxState {
  if (waitingSandboxIds.has(sandbox.id)) return 'attention';
  if (isSandboxReady(sandbox.phase)) return 'running';
  return sandbox.phase === 'Error' ? 'error' : 'stopped';
}

function getShortName(name: string, project: string): string {
  const prefix = `${project}-`;
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name;
}

/** Sandboxes of each project: the ones needing attention first, then the running ones, then the others. */
export function buildProjectTree(
  projects: readonly ProjectInfo[],
  sandboxes: readonly SandboxInfoWithGateway[],
  sessions: readonly AcpSessionInfo[],
): ProjectNode[] {
  const waitingSandboxIds = new Set(
    sessions.filter(session => session.status === 'waiting_input').map(session => session.sandboxId),
  );

  return projects.map(project => {
    const projectSandboxes = sandboxes
      .filter(sandbox => sandbox.project === project.name)
      .map(sandbox => {
        const state = getSandboxState(sandbox, waitingSandboxIds);
        return {
          id: sandbox.id,
          name: sandbox.name,
          shortName: getShortName(sandbox.name, project.name),
          state,
          stateLabel: state === 'attention' ? 'Needs input' : sandbox.phase,
          agentId: getAgentId(sandbox),
          createdAt: getReferenceTime(sandbox),
        };
      })
      .toSorted((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.shortName.localeCompare(b.shortName));
    return {
      project,
      sandboxes: projectSandboxes,
      needsAttention: projectSandboxes.some(sandbox => sandbox.state === 'attention'),
    };
  });
}

/** Names of the projects collapsed by the user. Empty when nothing usable is saved. */
export function loadCollapsedProjects(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter(name => typeof name === 'string') : [];
  } catch (err: unknown) {
    console.error('Unable to read the collapsed projects', err);
    return [];
  }
}

export function saveCollapsedProjects(names: readonly string[]): void {
  localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify(names));
}
