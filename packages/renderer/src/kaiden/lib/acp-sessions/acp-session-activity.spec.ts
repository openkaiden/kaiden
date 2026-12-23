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

import type { AcpFlowEvent, AcpFlowToolCallEvent } from '/@api/acp-session-info';

import { formatElapsed, getAcpSessionActivity } from './acp-session-activity';

function toolCall(overrides: Partial<AcpFlowToolCallEvent>): AcpFlowToolCallEvent {
  return {
    kind: 'tool_call',
    toolCallId: 'tc-1',
    title: 'Read src/index.ts',
    status: 'running',
    timestamp: 2000,
    ...overrides,
  };
}

describe('getAcpSessionActivity', () => {
  test('returns the generic label without timestamps when there are no events', () => {
    expect(getAcpSessionActivity([])).toEqual({ label: 'Working' });
  });

  test('returns the generic label with the turn start when only a prompt exists', () => {
    expect(getAcpSessionActivity([{ kind: 'prompt', text: 'hi', timestamp: 1000 }])).toEqual({
      label: 'Working',
      turnStartedAt: 1000,
    });
  });

  test('uses the title of the running tool call', () => {
    const events: AcpFlowEvent[] = [{ kind: 'prompt', text: 'hi', timestamp: 1000 }, toolCall({})];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Read src/index.ts',
      activityStartedAt: 2000,
      turnStartedAt: 1000,
    });
  });

  test('falls back to the generic label when the running tool call has an empty title', () => {
    const events: AcpFlowEvent[] = [{ kind: 'prompt', text: 'hi', timestamp: 1000 }, toolCall({ title: '  ' })];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Working',
      activityStartedAt: 2000,
      turnStartedAt: 1000,
    });
  });

  test('reports thinking when the latest update is thinking', () => {
    const events: AcpFlowEvent[] = [
      { kind: 'prompt', text: 'hi', timestamp: 1000 },
      toolCall({ status: 'completed' }),
      { kind: 'thinking', text: 'hmm', timestamp: 3000 },
    ];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Thinking',
      activityStartedAt: 3000,
      turnStartedAt: 1000,
    });
  });

  test('reports message streaming when the latest update is an agent message', () => {
    const events: AcpFlowEvent[] = [
      { kind: 'prompt', text: 'hi', timestamp: 1000 },
      { kind: 'thinking', text: 'hmm', timestamp: 2000 },
      { kind: 'agent_message', text: 'Here', timestamp: 4000 },
    ];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Writing response',
      activityStartedAt: 4000,
      turnStartedAt: 1000,
    });
  });

  test('follows the latest update when a new tool call starts after a message', () => {
    const events: AcpFlowEvent[] = [
      { kind: 'prompt', text: 'hi', timestamp: 1000 },
      { kind: 'agent_message', text: 'Let me check', timestamp: 2000 },
      toolCall({ toolCallId: 'tc-2', title: 'Run npm test', timestamp: 5000 }),
    ];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Run npm test',
      activityStartedAt: 5000,
      turnStartedAt: 1000,
    });
  });

  test('ignores non-activity updates such as plan, cost and status changes', () => {
    const events: AcpFlowEvent[] = [
      { kind: 'prompt', text: 'hi', timestamp: 1000 },
      toolCall({}),
      { kind: 'plan', steps: [{ title: 'step', state: 'running' }], progress: 0, timestamp: 2500 },
      {
        kind: 'cost_update',
        cost: { inputTokens: 0, outputTokens: 0, totalCost: 1, currency: 'USD' },
        timestamp: 2600,
      },
      { kind: 'status_change', from: 'idle', to: 'running', timestamp: 2700 },
    ];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Read src/index.ts',
      activityStartedAt: 2000,
      turnStartedAt: 1000,
    });
  });

  test('falls back to another running tool call when the latest one has completed', () => {
    const events: AcpFlowEvent[] = [
      { kind: 'prompt', text: 'hi', timestamp: 1000 },
      toolCall({ toolCallId: 'tc-1', title: 'Search files', timestamp: 2000 }),
      toolCall({ toolCallId: 'tc-2', title: 'Read a.ts', status: 'completed', timestamp: 3000 }),
    ];
    expect(getAcpSessionActivity(events)).toEqual({
      label: 'Search files',
      activityStartedAt: 2000,
      turnStartedAt: 1000,
    });
  });

  test('returns the generic label when all tool calls of the turn have finished', () => {
    const events: AcpFlowEvent[] = [{ kind: 'prompt', text: 'hi', timestamp: 1000 }, toolCall({ status: 'error' })];
    expect(getAcpSessionActivity(events)).toEqual({ label: 'Working', turnStartedAt: 1000 });
  });

  test('only considers events of the current turn', () => {
    const events: AcpFlowEvent[] = [
      { kind: 'prompt', text: 'first', timestamp: 1000 },
      toolCall({ timestamp: 1500 }),
      { kind: 'agent_message', text: 'done', timestamp: 1800 },
      { kind: 'prompt', text: 'second', timestamp: 6000 },
    ];
    expect(getAcpSessionActivity(events)).toEqual({ label: 'Working', turnStartedAt: 6000 });
  });
});

describe('formatElapsed', () => {
  test.each([
    { ms: -500, expected: '0s' },
    { ms: 0, expected: '0s' },
    { ms: 999, expected: '0s' },
    { ms: 5_000, expected: '5s' },
    { ms: 59_999, expected: '59s' },
    { ms: 60_000, expected: '1m 00s' },
    { ms: 125_000, expected: '2m 05s' },
    { ms: 3_600_000, expected: '1h 00m' },
    { ms: 3_780_000, expected: '1h 03m' },
  ])('formats $ms ms as $expected', ({ ms, expected }) => {
    expect(formatElapsed(ms)).toBe(expected);
  });
});
