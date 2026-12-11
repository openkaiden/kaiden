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

import type { HostPreset } from '@openkaiden/api';
import type { IpcMainInvokeEvent } from 'electron';
import { assert, beforeEach, describe, expect, test, vi } from 'vitest';

import type { IPCHandle } from '/@/plugin/api.js';
import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';

import { HostPresetRegistry } from './host-preset-registry.js';

const apiSender: ApiSenderType = { send: vi.fn(), receive: vi.fn() };
const ipcHandle: IPCHandle = vi.fn();

let registry: HostPresetRegistry;

describe('HostPresetRegistry', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    registry = new HostPresetRegistry(apiSender, ipcHandle);
  });

  test('registers and returns host presets', () => {
    const preset: HostPreset = { id: 'registries', name: 'Registries', hosts: [{ hostname: 'registry.npmjs.org' }] };
    registry.registerHostPreset(preset);
    expect(registry.getHostPresets()).toStrictEqual([preset]);
  });

  test('registers and send event', () => {
    const preset: HostPreset = { id: 'registries', name: 'Registries', hosts: [{ hostname: 'registry.npmjs.org' }] };
    registry.registerHostPreset(preset);
    expect(apiSender.send).toHaveBeenCalledWith('host-preset-registry:updated');
  });

  test('rejects a duplicate preset id', () => {
    const preset: HostPreset = { id: 'registries', name: 'Registries', hosts: [{ hostname: 'registry.npmjs.org' }] };
    registry.registerHostPreset(preset);
    expect(() => registry.registerHostPreset(preset)).toThrow(`Host preset with id 'registries' is already registered`);
  });

  test('removes a preset when its registration is disposed', () => {
    const preset: HostPreset = { id: 'registries', name: 'Registries', hosts: [{ hostname: 'registry.npmjs.org' }] };
    const registration = registry.registerHostPreset(preset);
    registration.dispose();
    expect(registry.getHostPresets()).toStrictEqual([]);
  });

  test('returns the hostnames of the given presets without duplicates', () => {
    registry.registerHostPreset({
      id: 'npm',
      name: 'npm',
      hosts: [{ hostname: 'registry.npmjs.org' }, { hostname: 'github.com' }],
    });
    registry.registerHostPreset({
      id: 'github',
      name: 'GitHub',
      hosts: [{ hostname: 'github.com' }, { hostname: '*.github.com' }],
    });
    registry.registerHostPreset({ id: 'other', name: 'Other', hosts: [{ hostname: 'example.com' }] });

    expect(registry.getHostnames(['npm', 'github'])).toStrictEqual([
      'registry.npmjs.org',
      'github.com',
      '*.github.com',
    ]);
  });

  test('rejects the hostnames of a preset which is not registered', () => {
    expect(() => registry.getHostnames(['unknown'])).toThrow(`Host preset with id 'unknown' is not registered`);
  });

  test('init exposes host presets over IPC', async () => {
    const preset: HostPreset = { id: 'registries', name: 'Registries', hosts: [{ hostname: 'registry.npmjs.org' }] };
    registry.init();
    registry.registerHostPreset(preset);
    expect(ipcHandle).toHaveBeenCalledWith('host-preset-registry:getHostPresets', expect.any(Function));
    const handler = vi.mocked(ipcHandle).mock.calls[0]?.[1];
    assert(handler);
    const result = await handler({} as IpcMainInvokeEvent);
    expect(result).toStrictEqual([preset]);
  });

  test('sends an update event when a registration is disposed', () => {
    const preset: HostPreset = { id: 'registries', name: 'Registries', hosts: [{ hostname: 'registry.npmjs.org' }] };
    const registration = registry.registerHostPreset(preset);
    vi.mocked(apiSender.send).mockClear();
    registration.dispose();
    expect(apiSender.send).toHaveBeenCalledWith('host-preset-registry:updated');
  });
});
