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

import { formatGitUrl } from '/@/kaiden/lib/templates/git-url-utils';
import { PROJECT_NAME_PATTERN, type ProjectInfo } from '/@api/project-info';

function withoutTrailingSeparators(folder: string): string {
  return folder.replace(/[\\/]+$/, '');
}

/** Valid and available project name based on the folder name, or an empty string when the folder name has no usable character. */
export function suggestProjectName(folder: string, existingNames: readonly string[]): string {
  const basename = withoutTrailingSeparators(folder).split(/[\\/]/).at(-1) ?? '';
  const name = basename
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (!name) {
    return '';
  }

  let suggestion = name;
  let count = 2;
  while (existingNames.includes(suggestion)) {
    suggestion = `${name}-${count++}`;
  }
  return suggestion;
}

export function getProjectNameError(name: string, existingNames: readonly string[]): string | undefined {
  if (!name) {
    return 'Enter a project name';
  }
  if (!PROJECT_NAME_PATTERN.test(name)) {
    return 'Use lowercase letters and digits, separated by single hyphens';
  }
  if (existingNames.includes(name)) {
    return `A project named "${name}" already exists`;
  }
  return undefined;
}

export function findProjectByFolder(folder: string, projects: readonly ProjectInfo[]): ProjectInfo | undefined {
  const path = withoutTrailingSeparators(folder);
  return projects.find(project => withoutTrailingSeparators(project.path) === path);
}

/** Git remote to display, without its scheme nor the user or token it may contain. */
export function formatGitRemote(url: string): string {
  return formatGitUrl(url)
    .replace(/^[a-z+]+:\/\//, '')
    .replace(/^[^/]*@/, '');
}

/** Whether the URL is the page of the project, or one of its sub-pages. */
export function isProjectUrl(url: string, name: string): boolean {
  const projectUrl = `/projects/${encodeURIComponent(name)}`;
  return url === projectUrl || url.startsWith(`${projectUrl}/`);
}
