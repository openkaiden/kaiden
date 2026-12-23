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

import { assert, beforeEach, expect, test, vi } from 'vitest';

import type { AcpFlowEventUpdate } from '/@api/acp-session-info';

import { onAcpFlowEventUpdate } from './acp-sessions.svelte';

const callbacks = new Map<string, (data: unknown) => void>();
const disposable = { dispose: vi.fn() };

beforeEach(() => {
  vi.resetAllMocks();
  callbacks.clear();
  // window.events is not a preload method, so the shared setup does not auto-mock it
  Object.defineProperty(window, 'events', {
    value: {
      receive: vi.fn((channel: string, callback: (data: unknown) => void) => {
        callbacks.set(channel, callback);
        return disposable;
      }),
    },
    configurable: true,
  });
});

test('forwards incremental event updates to the listener', () => {
  const listener = vi.fn();
  const update: AcpFlowEventUpdate = {
    sessionId: 'session-1',
    index: 0,
    event: { kind: 'prompt', text: 'hello', timestamp: 1 },
  };

  const subscription = onAcpFlowEventUpdate(listener);
  const callback = callbacks.get('acp-session-event');
  assert(callback);
  callback(update);

  expect(subscription).toBe(disposable);
  expect(listener).toHaveBeenCalledWith(update);
});

test('ignores malformed payloads', () => {
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const listener = vi.fn();

  onAcpFlowEventUpdate(listener);
  const callback = callbacks.get('acp-session-event');
  assert(callback);
  callback({ sessionId: 'session-1' });

  expect(listener).not.toHaveBeenCalled();
  expect(consoleSpy).toHaveBeenCalledWith('Ignoring malformed ACP session event update', { sessionId: 'session-1' });
});
