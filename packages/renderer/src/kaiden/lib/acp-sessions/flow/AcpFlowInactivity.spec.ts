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
import '@testing-library/jest-dom/vitest';

import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, expect, test, vi } from 'vitest';

import type { AcpFlowInactivityEvent } from '/@api/acp-session-info';

import AcpFlowInactivity from './AcpFlowInactivity.svelte';

const PENDING_EVENT: AcpFlowInactivityEvent = {
  kind: 'inactivity',
  requestId: 'req-1',
  quietSeconds: 300,
  resolved: false,
  timestamp: 1000,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(window.respondToAcpRequest).mockResolvedValue(undefined);
});

test('should tell the user how long the agent has been quiet', () => {
  render(AcpFlowInactivity, { event: PENDING_EVENT, sessionId: 'session-1' });
  expect(screen.getByText(/No update from the agent for 300 seconds/)).toBeInTheDocument();
});

test.each([
  { label: 'Keep waiting', choice: 'wait' },
  { label: 'Stop turn', choice: 'stop' },
])('should send the $choice choice when clicking $label', async ({ label, choice }) => {
  render(AcpFlowInactivity, { event: PENDING_EVENT, sessionId: 'session-1' });

  await fireEvent.click(screen.getByRole('button', { name: label }));

  expect(window.respondToAcpRequest).toHaveBeenCalledWith({
    sessionId: 'session-1',
    requestId: 'req-1',
    type: 'inactivity',
    data: { choice },
  });
});

test.each([
  { choice: 'wait' as const, text: 'You chose to keep waiting.' },
  { choice: 'stop' as const, text: 'You stopped the turn.' },
  { choice: undefined, text: 'The agent resumed or the turn ended.' },
])('should show the resolution and no buttons once resolved with $choice', ({ choice, text }) => {
  render(AcpFlowInactivity, { event: { ...PENDING_EVENT, resolved: true, choice }, sessionId: 'session-1' });

  expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Keep waiting' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Stop turn' })).not.toBeInTheDocument();
});
