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

import type { ExtensionContext, HostPreset } from '@openkaiden/api';
import * as extensionApi from '@openkaiden/api';
import { assert, beforeEach, expect, test, vi } from 'vitest';

import { activate, deactivate } from './extension';

vi.mock('@openkaiden/api');

// bare hostname: dot-separated DNS labels, no scheme, path, port, space or wildcard
const BARE_HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

let extensionContext: ExtensionContext;

function registeredPresets(): HostPreset[] {
  return vi.mocked(extensionApi.workspace.registerHostPreset).mock.calls.map(([preset]) => preset);
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.mocked(extensionApi.workspace.registerHostPreset).mockImplementation(() => ({
    dispose: (): void => {},
  }));
  extensionContext = { subscriptions: [] } as unknown as ExtensionContext;

  await activate(extensionContext);
});

test('activate registers the expected presets and no other', () => {
  expect(registeredPresets().map(preset => preset.id)).toEqual([
    'github',
    'python',
    'javascript',
    'java',
    'rust',
    'go',
  ]);
});

test.each(['github', 'python', 'javascript', 'java', 'rust', 'go'])('preset %s has a name and hosts', id => {
  const preset = registeredPresets().find(candidate => candidate.id === id);

  assert(preset);
  expect(preset.name).not.toBe('');
  expect(preset.hosts.length).toBeGreaterThan(0);
});

test('preset ids are unique', () => {
  const ids = registeredPresets().map(preset => preset.id);

  expect(new Set(ids).size).toBe(ids.length);
});

test('hostnames are unique within each preset', () => {
  for (const preset of registeredPresets()) {
    const hostnames = preset.hosts.map(host => host.hostname);
    expect(new Set(hostnames).size, `duplicate hostname in preset ${preset.id}`).toBe(hostnames.length);
  }
});

test('hostnames are exact bare hostnames', () => {
  for (const preset of registeredPresets()) {
    for (const host of preset.hosts) {
      expect(host.hostname, `invalid hostname in preset ${preset.id}`).toMatch(BARE_HOSTNAME);
    }
  }
});

test('every registered preset disposable is added to the subscriptions', () => {
  const disposables = vi.mocked(extensionApi.workspace.registerHostPreset).mock.results.map(result => result.value);

  expect(disposables).toHaveLength(registeredPresets().length);
  expect(extensionContext.subscriptions).toEqual(disposables);
});

test('deactivate does not throw', () => {
  expect(() => deactivate()).not.toThrow();
});
