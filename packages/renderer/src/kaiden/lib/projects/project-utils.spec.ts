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

import { describe, expect, test } from 'vitest';

import type { ProjectInfo } from '/@api/project-info';

import {
  findProjectByFolder,
  formatGitRemote,
  getProjectNameError,
  isPageOpen,
  suggestProjectName,
} from './project-utils';

describe('suggestProjectName', () => {
  test.each([
    { folder: '/code/api', expected: 'api' },
    { folder: '/code/api/', expected: 'api' },
    { folder: 'C:\\code\\My App', expected: 'my-app' },
    { folder: '/code/Café_Menu (v2)', expected: 'cafe-menu-v2' },
    { folder: '/code/.dotfiles', expected: 'dotfiles' },
    { folder: '/code/日本', expected: '' },
    { folder: '/', expected: '' },
  ])('suggests "$expected" for $folder', ({ folder, expected }) => {
    expect(suggestProjectName(folder, [])).toBe(expected);
  });

  test('adds the first available number when the name is taken', () => {
    expect(suggestProjectName('/code/api', ['api'])).toBe('api-2');
    expect(suggestProjectName('/code/api', ['api', 'api-2', 'api-4'])).toBe('api-3');
  });
});

describe('getProjectNameError', () => {
  test.each([
    { name: '', error: 'Enter a project name' },
    { name: 'My App', error: 'Use lowercase letters and digits, separated by single hyphens' },
    { name: 'my--app', error: 'Use lowercase letters and digits, separated by single hyphens' },
    { name: 'api', error: 'A project named "api" already exists' },
    { name: 'my-app', error: undefined },
  ])('returns $error for "$name"', ({ name, error }) => {
    expect(getProjectNameError(name, ['api'])).toBe(error);
  });
});

test('findProjectByFolder ignores trailing separators', () => {
  const api: ProjectInfo = { name: 'api', displayName: 'My API', path: '/code/api' };

  expect(findProjectByFolder('/code/api', [api])).toBe(api);
  expect(findProjectByFolder('/code/api/', [api])).toBe(api);
  expect(findProjectByFolder('/code/api-2', [api])).toBeUndefined();
});

test.each([
  'https://github.com/acme/api.git',
  'https://user:token@github.com/acme/api.git',
  'ssh://git@github.com/acme/api.git',
])('formatGitRemote only keeps the host and repository of %s', url => {
  expect(formatGitRemote(url)).toBe('github.com/acme/api');
});

test('formatGitRemote removes the user of a short SSH url', () => {
  expect(formatGitRemote('git@github.com:acme/api.git')).toBe('github.com:acme/api');
});

test.each([
  { url: '/projects/api', expected: true },
  { url: '/projects/api/settings', expected: true },
  { url: '/projects/api-2', expected: false },
  { url: '/', expected: false },
])('isPageOpen is $expected for "$url"', ({ url, expected }) => {
  expect(isPageOpen(url, '/projects/api')).toBe(expected);
});
