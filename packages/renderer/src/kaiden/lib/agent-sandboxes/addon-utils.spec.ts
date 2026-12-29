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

import type { Addon } from '@openkaiden/api';
import { expect, test } from 'vitest';

import { AddonUtils } from './addon-utils';

const addonUtils = new AddonUtils();

const claude: Addon = {
  id: 'claude',
  name: 'claude',
  displayName: 'Claude Code',
  publisher: { name: 'kaiden', displayName: 'Kaiden' },
  ociImage: 'ghcr.io/addons/claude@sha256:9',
  category: 'agents',
};
const git: Addon = {
  id: 'git',
  name: 'git',
  displayName: 'Git',
  publisher: { name: 'kaiden', displayName: 'Kaiden' },
  description: 'Statically linked Git with HTTPS support',
  version: '2.56.1',
  ociImage: 'ghcr.io/addons/git@sha256:2',
  category: 'devtools',
};
const githubCli: Addon = {
  id: 'github-cli',
  name: 'github-cli',
  displayName: 'GitHub CLI',
  publisher: { name: 'kaiden', displayName: 'Kaiden' },
  description: 'gh for GitHub operations',
  ociImage: 'ghcr.io/addons/gh@sha256:4',
  category: 'devtools',
};
const node: Addon = {
  id: 'node-24',
  name: 'node-24',
  displayName: 'Node.js 24',
  publisher: { name: 'kaiden', displayName: 'Kaiden' },
  ociImage: 'ghcr.io/addons/node@sha256:3',
  category: 'runtimes',
};
const misc: Addon = {
  id: 'misc',
  name: 'misc',
  displayName: 'Misc',
  publisher: { name: 'kaiden', displayName: 'Kaiden' },
  ociImage: 'ghcr.io/addons/misc@sha256:5',
};

test('getCatalogAddons hides agent addons whatever their image', () => {
  expect(addonUtils.getCatalogAddons([claude, git, node, misc])).toStrictEqual([git, node, misc]);
});

test('getAddonCategories returns sorted unique categories', () => {
  expect(addonUtils.getAddonCategories([node, git, githubCli, misc])).toStrictEqual(['devtools', 'runtimes']);
});

test.each([
  { label: 'everything for an empty search', searchTerm: '', category: undefined, expected: [git, githubCli, node] },
  { label: 'a name match', searchTerm: 'node', category: undefined, expected: [node] },
  { label: 'a description match', searchTerm: 'https', category: undefined, expected: [git] },
  { label: 'every keyword', searchTerm: 'git cli', category: undefined, expected: [githubCli] },
  { label: 'a category', searchTerm: '', category: 'runtimes', expected: [node] },
  { label: 'a category and a search', searchTerm: 'gh', category: 'devtools', expected: [githubCli] },
])('filterAddons keeps $label', ({ searchTerm, category, expected }) => {
  expect(addonUtils.filterAddons([git, githubCli, node], searchTerm, category)).toStrictEqual(expected);
});

test('getSelectedAddonImages maps selected ids to images and ignores unknown ids', () => {
  expect(addonUtils.getSelectedAddonImages([git, node], ['node-24', 'missing', 'git'])).toStrictEqual([
    'ghcr.io/addons/git@sha256:2',
    'ghcr.io/addons/node@sha256:3',
  ]);
});

test.each([
  { label: 'adds an unselected id', selected: ['git'], id: 'node-24', expected: ['git', 'node-24'] },
  { label: 'removes a selected id', selected: ['git', 'node-24'], id: 'git', expected: ['node-24'] },
  { label: 'keeps the other ids', selected: ['a', 'git', 'b'], id: 'git', expected: ['a', 'b'] },
])('toggleAddon $label', ({ selected, id, expected }) => {
  expect(addonUtils.toggleAddon(selected, id)).toStrictEqual(expected);
});

test.each([
  {
    label: 'pairs each agent image with its catalog addon',
    images: ['ghcr.io/addons/claude@sha256:9'],
    expected: [{ ociImage: 'ghcr.io/addons/claude@sha256:9', addon: claude }],
  },
  {
    label: 'keeps an image missing from the catalog without addon',
    images: ['ghcr.io/addons/unknown@sha256:0'],
    expected: [{ ociImage: 'ghcr.io/addons/unknown@sha256:0', addon: undefined }],
  },
  { label: 'returns nothing when the agent has no images', images: undefined, expected: [] },
  {
    label: 'keeps a shared image once',
    images: ['ghcr.io/addons/claude@sha256:9', 'ghcr.io/addons/claude@sha256:9'],
    expected: [{ ociImage: 'ghcr.io/addons/claude@sha256:9', addon: claude }],
  },
])('getAgentAddons $label', ({ images, expected }) => {
  expect(addonUtils.getAgentAddons([claude, git], images)).toStrictEqual(expected);
});

test('getSelectedAddonImages ignores a selected addon that became an agent', () => {
  expect(addonUtils.getSelectedAddonImages([claude, git], ['claude', 'git'])).toStrictEqual([
    'ghcr.io/addons/git@sha256:2',
  ]);
});
