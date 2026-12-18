/**********************************************************************
 * Copyright (C) 2024 Red Hat, Inc.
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

import { contributions } from '/@/stores/contribs';
import { webviews } from '/@/stores/webviews';
import type { ContributionInfo } from '/@api/contribution-info';
import type { WebviewInfo } from '/@api/webview-info';

import { createNavigationExtensionGroup } from './navigation-registry-extension.svelte';

function createContribution(overrides: Partial<ContributionInfo>): ContributionInfo {
  return {
    id: 'contribution-id',
    extensionId: 'extension-id',
    description: 'description',
    displayName: 'Display name',
    name: 'contribution',
    type: 'docker',
    uiUri: 'http://localhost',
    version: '1.0.0',
    publisher: 'publisher',
    icon: 'data:image/svg+xml;base64,icon',
    hostEnvPath: '',
    storagePath: '',
    ...overrides,
  };
}

function createWebview(overrides: Partial<WebviewInfo>): WebviewInfo {
  return {
    id: 'webview-id',
    uuid: 'webview-uuid',
    viewType: 'view-type',
    sourcePath: '/source/path',
    icon: undefined,
    name: 'webview',
    html: '',
    state: undefined,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  contributions.set([]);
  webviews.set([]);
});

test('extension group links to the Extensions page under Settings', () => {
  const group = createNavigationExtensionGroup();

  expect(group.name).toBe('Extensions');
  expect(group.type).toBe('group');
  expect(group.link).toBe('/preferences/extensions');
  expect(group.tooltip).toBe('Extensions');
  expect(group.counter).toBe(0);
  expect(group.items).toStrictEqual([]);
});

test('extension group exposes contributions as entries', () => {
  const group = createNavigationExtensionGroup();

  contributions.set([createContribution({ name: 'ai-lab', icon: 'data:image/svg+xml;base64,abc' })]);

  expect(group.items).toHaveLength(1);
  expect(group.items?.[0]).toMatchObject({
    name: 'ai-lab',
    link: '/contribs/ai-lab',
    tooltip: 'ai-lab',
    type: 'entry',
    icon: { iconImage: 'data:image/svg+xml;base64,abc' },
  });
});

test('extension group exposes webviews as entries', () => {
  const group = createNavigationExtensionGroup();

  webviews.set([createWebview({ id: 'webview-1', name: 'My webview', icon: 'data:image/png;base64,abc' })]);

  expect(group.items).toHaveLength(1);
  expect(group.items?.[0]).toMatchObject({
    name: 'My webview',
    link: '/webviews/webview-1',
    tooltip: 'My webview',
    type: 'entry',
    icon: { iconImage: 'data:image/png;base64,abc' },
  });
});

test('extension group lists contributions before webviews', () => {
  const group = createNavigationExtensionGroup();

  contributions.set([createContribution({ name: 'ai-lab' })]);
  webviews.set([createWebview({ id: 'webview-1', name: 'My webview' })]);

  expect(group.items?.map(item => item.link)).toStrictEqual(['/contribs/ai-lab', '/webviews/webview-1']);
});
