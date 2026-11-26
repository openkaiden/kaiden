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

import { get } from 'svelte/store';
import { beforeEach, expect, test, vi } from 'vitest';

import {
  allOpenshellSandboxes,
  clearSandboxPendingAction,
  openshellSandboxes,
  type SandboxInfoWithGateway,
} from '/@/kaiden/stores/openshell-sandboxes';

import {
  getSandboxRunAction,
  isSandboxReady,
  isSandboxRunActionEnabled,
  isSandboxTransitioning,
  runSandboxAction,
  startOrStopSandbox,
  waitForSandboxPhaseChange,
} from './workspace-utils';

const sandbox: SandboxInfoWithGateway = {
  id: 'sandbox-1',
  name: 'my-sandbox',
  phase: 'Ready',
  gatewayName: 'remote-gateway',
};

function setSandboxPhase(phase: SandboxInfoWithGateway['phase']): void {
  openshellSandboxes.set([
    {
      gateway: { name: 'remote-gateway', endpoint: 'http://localhost:18080', canStart: true, canStop: true },
      sandboxes: [{ ...sandbox, phase }],
    },
  ]);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  clearSandboxPendingAction(sandbox.id);
  vi.mocked(window.startOpenshellSandbox).mockResolvedValue(undefined);
  vi.mocked(window.stopOpenshellSandbox).mockResolvedValue(undefined);
});

test.each([
  { phase: 'Ready', expected: true },
  { phase: 'Stopped', expected: false },
  { phase: 'Starting', expected: false },
  { phase: 'Stopping', expected: false },
  { phase: 'Suspending', expected: false },
  { phase: 'Suspended', expected: false },
  { phase: 'Error', expected: false },
] as const)('isSandboxReady returns $expected for phase $phase', ({ phase, expected }) => {
  expect(isSandboxReady(phase)).toBe(expected);
});

test.each([
  { phase: 'Ready', expected: 'stop' },
  { phase: 'Stopping', expected: 'stop' },
  { phase: 'Stopped', expected: 'start' },
  { phase: 'Starting', expected: 'start' },
  { phase: 'Suspending', expected: 'start' },
  { phase: 'Suspended', expected: 'start' },
  { phase: 'Error', expected: 'start' },
] as const)('getSandboxRunAction returns $expected for phase $phase', ({ phase, expected }) => {
  expect(getSandboxRunAction(phase)).toBe(expected);
});

test.each([
  { phase: 'Ready', expected: true },
  { phase: 'Stopped', expected: true },
  { phase: 'Starting', expected: false },
  { phase: 'Stopping', expected: false },
  { phase: 'Deleting', expected: false },
  { phase: 'Suspending', expected: false },
  { phase: 'Suspended', expected: false },
  { phase: 'Completed', expected: false },
  { phase: 'Error', expected: false },
] as const)('isSandboxRunActionEnabled returns $expected for phase $phase', ({ phase, expected }) => {
  expect(isSandboxRunActionEnabled(phase)).toBe(expected);
});

test.each([
  { phase: 'Provisioning', expected: true },
  { phase: 'Starting', expected: true },
  { phase: 'Stopping', expected: true },
  { phase: 'Deleting', expected: true },
  { phase: 'Suspending', expected: true },
  { phase: 'Ready', expected: false },
  { phase: 'Stopped', expected: false },
  { phase: 'Suspended', expected: false },
  { phase: 'Completed', expected: false },
] as const)('isSandboxTransitioning returns $expected for phase $phase', ({ phase, expected }) => {
  expect(isSandboxTransitioning(phase)).toBe(expected);
});

test('runSandboxAction stops the sandbox on its gateway', async () => {
  await runSandboxAction(sandbox, 'stop');

  expect(window.stopOpenshellSandbox).toHaveBeenCalledWith('my-sandbox', 'remote-gateway');
  expect(window.startOpenshellSandbox).not.toHaveBeenCalled();
});

test('runSandboxAction starts the sandbox on its gateway', async () => {
  await runSandboxAction(sandbox, 'start');

  expect(window.startOpenshellSandbox).toHaveBeenCalledWith('my-sandbox', 'remote-gateway');
  expect(window.stopOpenshellSandbox).not.toHaveBeenCalled();
});

test('runSandboxAction propagates failures', async () => {
  vi.mocked(window.stopOpenshellSandbox).mockRejectedValue(new Error('stop failed'));

  await expect(runSandboxAction(sandbox, 'stop')).rejects.toThrow('stop failed');
});

test('startOrStopSandbox marks the sandbox pending until the phase changes', async () => {
  setSandboxPhase('Ready');
  let resolveStop: (() => void) | undefined;
  vi.mocked(window.stopOpenshellSandbox).mockImplementation(
    () => new Promise<void>(resolve => (resolveStop = resolve)),
  );

  const pending = startOrStopSandbox(sandbox, 'Ready');

  expect(get(allOpenshellSandboxes).find(s => s.id === sandbox.id)?.pendingAction).toBe('stop');

  resolveStop?.();
  setSandboxPhase('Stopping');
  await pending;

  expect(get(allOpenshellSandboxes).find(s => s.id === sandbox.id)?.pendingAction).toBeUndefined();
});

test('startOrStopSandbox clears pending when the action fails', async () => {
  vi.mocked(window.startOpenshellSandbox).mockRejectedValue(new Error('start failed'));

  await expect(startOrStopSandbox(sandbox, 'Stopped')).rejects.toThrow('start failed');

  expect(window.startOpenshellSandbox).toHaveBeenCalledWith('my-sandbox', 'remote-gateway');
  expect(get(allOpenshellSandboxes).find(s => s.id === sandbox.id)?.pendingAction).toBeUndefined();
});

test('waitForSandboxPhaseChange resolves immediately when the phase already changed', async () => {
  setSandboxPhase('Stopping');

  await expect(waitForSandboxPhaseChange(sandbox.id, 'Ready', 1000)).resolves.toBeUndefined();
});

test('waitForSandboxPhaseChange resolves when the sandbox leaves the previous phase', async () => {
  setSandboxPhase('Ready');

  const pending = waitForSandboxPhaseChange(sandbox.id, 'Ready', 1000);
  setSandboxPhase('Stopping');

  await expect(pending).resolves.toBeUndefined();
});

test('waitForSandboxPhaseChange resolves when the sandbox is gone', async () => {
  setSandboxPhase('Ready');

  const pending = waitForSandboxPhaseChange(sandbox.id, 'Ready', 1000);
  openshellSandboxes.set([]);

  await expect(pending).resolves.toBeUndefined();
});

test('waitForSandboxPhaseChange gives up after the timeout', async () => {
  const originalDebug = console.debug;
  console.debug = vi.fn();

  try {
    setSandboxPhase('Ready');

    const pending = waitForSandboxPhaseChange(sandbox.id, 'Ready', 1000);
    await vi.advanceTimersByTimeAsync(1000);

    await expect(pending).resolves.toBeUndefined();
    expect(console.debug).toHaveBeenCalledWith(
      '[agent-workspaces] sandbox "sandbox-1" is still in phase "Ready" after 1000ms, re-enabling its actions',
    );
  } finally {
    console.debug = originalDebug;
  }
});
