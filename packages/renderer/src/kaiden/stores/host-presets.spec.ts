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
import { get } from 'svelte/store';
import { beforeEach, expect, test, vi } from 'vitest';

import { hostPresets } from '/@/kaiden/stores/host-presets';

const registries: HostPreset = {
  id: 'registries',
  name: 'Registries',
  hosts: [{ hostname: 'registry.npmjs.org' }],
};

beforeEach(() => {
  vi.resetAllMocks();
  hostPresets.set([]);
});

test.each(['system-ready', 'extensions-already-started'])('fetches host presets on %s', async eventName => {
  vi.mocked(window.getHostPresets).mockResolvedValue([registries]);

  window.dispatchEvent(new Event(eventName));

  await vi.waitFor(() => expect(get(hostPresets)).toStrictEqual([registries]));
});
