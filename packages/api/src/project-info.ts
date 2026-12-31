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

/** Lowercase letters and digits, separated by single hyphens. */
export const PROJECT_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A folder on this computer that sandboxes work on. */
export interface ProjectInfo {
  /** Unique and immutable identifier, matching `PROJECT_NAME_PATTERN`. */
  name: string;
  /** Editable label shown to the user. */
  displayName: string;
  /** Absolute path of the folder, with symbolic links resolved. Unique across projects. */
  path: string;
  /** Setups that start a sandbox in one click, in the order they were added. Undefined when there is none. */
  startShortcuts?: ProjectStartShortcut[];
}

/** Has no name of its own: it is shown with the name of its template. */
export interface ProjectStartShortcut {
  id: string;
  /** Id of a sandbox template. The template may no longer exist. */
  template: string;
  /** Id of the agent. */
  agent: string;
  /** Model, in the format of `AgentSandboxCreateOptions.model`. */
  model: string;
}

export type ProjectStartShortcutCreateOptions = Omit<ProjectStartShortcut, 'id'>;

export interface ProjectCreateOptions {
  name: string;
  /** Defaults to `name`. */
  displayName?: string;
  /** Absolute path of an existing folder, or a path starting with `~/`. */
  path: string;
}

/** A folder that can be used by a project. */
export interface ProjectFolderAnalysis {
  /** Absolute path of the folder, with symbolic links resolved. */
  path: string;
  /** Project that already uses the folder. Undefined when there is none. */
  project?: ProjectInfo;
  /** URL of the git remote. Undefined when there is none. */
  gitRepository?: string;
  /** Current git branch. Undefined when the folder is not a git repository. */
  gitBranch?: string;
}

export type ProjectUpdateOptions = Partial<Omit<ProjectInfo, 'name' | 'startShortcuts'>>;
