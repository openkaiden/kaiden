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

import type { AcpFlowEvent } from '/@api/acp-session-info';

import { applyAcpFlowEventUpdate, isAcpFlowEventUpdate } from './acp-flow-events';

const PROMPT: AcpFlowEvent = { kind: 'prompt', text: 'hello', timestamp: 1 };
const MESSAGE: AcpFlowEvent = { kind: 'agent_message', text: 'Hi', turn: 0, timestamp: 2 };

describe('isAcpFlowEventUpdate', () => {
  test('accepts a well-formed update', () => {
    expect(isAcpFlowEventUpdate({ sessionId: 's1', index: 0, event: PROMPT })).toBe(true);
  });

  test.each([
    ['undefined', undefined],
    ['a string', 'update'],
    ['missing sessionId', { index: 0, event: PROMPT }],
    ['non-string sessionId', { sessionId: 1, index: 0, event: PROMPT }],
    ['missing index', { sessionId: 's1', event: PROMPT }],
    ['negative index', { sessionId: 's1', index: -1, event: PROMPT }],
    ['fractional index', { sessionId: 's1', index: 0.5, event: PROMPT }],
    ['missing event', { sessionId: 's1', index: 0 }],
    ['non-object event', { sessionId: 's1', index: 0, event: 'prompt' }],
  ])('rejects %s', (_label, data) => {
    expect(isAcpFlowEventUpdate(data)).toBe(false);
  });
});

describe('applyAcpFlowEventUpdate', () => {
  test('replaces the event at an existing index without touching the others', () => {
    const events = [PROMPT, MESSAGE];
    const updated: AcpFlowEvent = { ...MESSAGE, text: 'Hi there' };

    expect(applyAcpFlowEventUpdate(events, { sessionId: 's1', index: 1, event: updated })).toBe(true);

    expect(events).toEqual([PROMPT, updated]);
    expect(events[0]).toBe(PROMPT);
  });

  test('appends an event whose index is the end of the list', () => {
    const events = [PROMPT];

    expect(applyAcpFlowEventUpdate(events, { sessionId: 's1', index: 1, event: MESSAGE })).toBe(true);

    expect(events).toEqual([PROMPT, MESSAGE]);
  });

  test('reports a gap and leaves the list unchanged when the index is past the end', () => {
    const events = [PROMPT];

    expect(applyAcpFlowEventUpdate(events, { sessionId: 's1', index: 2, event: MESSAGE })).toBe(false);

    expect(events).toEqual([PROMPT]);
  });
});
