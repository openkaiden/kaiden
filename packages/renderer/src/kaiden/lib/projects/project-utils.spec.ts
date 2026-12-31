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

import { expect, test } from 'vitest';

import { formatGitDetails, formatGitRemote, isProjectUrl } from './project-utils';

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
  {
    git: { gitRepository: 'https://user:token@github.com/acme/web.git', gitBranch: 'main' },
    expected: 'git remote github.com/acme/web · main',
  },
  { git: { gitRepository: 'https://github.com/acme/web.git' }, expected: 'git remote github.com/acme/web' },
  { git: { gitBranch: 'main' }, expected: 'git branch main' },
  { git: {}, expected: undefined },
])('formatGitDetails returns $expected', ({ git, expected }) => {
  expect(formatGitDetails({ path: '/code/web', ...git })).toBe(expected);
});

test('formatGitDetails returns undefined without an analysis', () => {
  expect(formatGitDetails(undefined)).toBeUndefined();
});

test.each([
  { url: '/projects/api', expected: true },
  { url: '/projects/api/settings', expected: true },
  { url: '/projects/api-2', expected: false },
  { url: '/', expected: false },
])('isProjectUrl is $expected for "$url"', ({ url, expected }) => {
  expect(isProjectUrl(url, 'api')).toBe(expected);
});
