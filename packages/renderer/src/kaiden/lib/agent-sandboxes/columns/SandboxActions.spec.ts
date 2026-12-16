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

import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { beforeEach, expect, test, vi } from 'vitest';

import {
  allOpenshellSandboxes,
  clearSandboxActionError,
  clearSandboxPendingAction,
  openshellSandboxes,
  type SandboxInfoWithGateway,
  setSandboxActionError,
} from '/@/kaiden/stores/openshell-sandboxes';
import { withConfirmation } from '/@/lib/dialogs/messagebox-utils';

import SandboxActions from './SandboxActions.svelte';

vi.mock(import('/@/lib/dialogs/messagebox-utils'));

const sandbox: SandboxInfoWithGateway = {
  id: 'sandbox-1',
  name: 'shared-name',
  phase: 'Ready',
  gatewayName: 'remote-gateway',
};

function setStorePhase(phase: SandboxInfoWithGateway['phase']): void {
  openshellSandboxes.set([
    {
      gateway: { name: 'remote-gateway', endpoint: 'http://localhost:18080', canStart: false, canStop: false },
      sandboxes: [{ id: 'sandbox-1', name: 'shared-name', phase }],
    },
  ]);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(withConfirmation).mockImplementation(action => action());
  vi.mocked(window.deleteOpenshellSandbox).mockResolvedValue(undefined);
  clearSandboxActionError(sandbox.id);
  clearSandboxPendingAction(sandbox.id);
  openshellSandboxes.set([
    {
      gateway: { name: 'remote-gateway', endpoint: 'http://localhost:18080', canStart: false, canStop: false },
      sandboxes: [{ id: 'sandbox-1', name: 'shared-name', phase: 'Ready' }],
    },
  ]);
});

test('deletes the sandbox from its gateway', async () => {
  render(SandboxActions, { object: sandbox });

  await fireEvent.click(screen.getByRole('button', { name: 'Remove sandbox' }));

  expect(window.deleteOpenshellSandbox).toHaveBeenCalledWith('shared-name', 'remote-gateway');
});

test('displays error message when actionError is set on the object', async () => {
  render(SandboxActions, { object: { ...sandbox, actionError: 'sandbox is busy' } });

  await fireEvent.mouseEnter(screen.getByTestId('tooltip-trigger'));

  expect(await screen.findByText('sandbox is busy')).toBeInTheDocument();
});

test('sets actionError via store when delete fails', async () => {
  vi.mocked(window.deleteOpenshellSandbox).mockRejectedValue(new Error('sandbox is busy'));
  render(SandboxActions, { object: sandbox });

  await fireEvent.click(screen.getByRole('button', { name: 'Remove sandbox' }));

  await waitFor(() =>
    expect(get(allOpenshellSandboxes).find(s => s.id === sandbox.id)?.actionError).toBe('Error: sandbox is busy'),
  );
});

test('clears previous actionError before deleting again', async () => {
  setSandboxActionError(sandbox.id, 'Error: sandbox is busy');
  render(SandboxActions, { object: sandbox });

  await fireEvent.click(screen.getByRole('button', { name: 'Remove sandbox' }));

  await waitFor(() => expect(window.deleteOpenshellSandbox).toHaveBeenCalledWith('shared-name', 'remote-gateway'));
  expect(get(allOpenshellSandboxes).find(s => s.id === sandbox.id)?.actionError).toBeUndefined();
});

test.each([
  { phase: 'Ready', name: 'Stop sandbox' },
  { phase: 'Stopped', name: 'Start sandbox' },
] as const)('shows enabled $name button when phase is $phase', ({ phase, name }) => {
  render(SandboxActions, { object: { ...sandbox, phase } });

  expect(screen.getByRole('button', { name })).toBeEnabled();
});

test.each([
  'Starting',
  'Stopping',
  'Provisioning',
  'Deleting',
  'Suspending',
  'Suspended',
  'Completed',
] as const)('disables start/stop button while phase is %s', phase => {
  render(SandboxActions, { object: { ...sandbox, phase } });

  expect(screen.getByRole('button', { name: /^(Start|Stop) sandbox$/ })).toBeDisabled();
});

test('stops a running sandbox on its gateway', async () => {
  vi.mocked(window.stopOpenshellSandbox).mockImplementation(async () => setStorePhase('Stopping'));
  render(SandboxActions, { object: sandbox });

  await fireEvent.click(screen.getByRole('button', { name: 'Stop sandbox' }));

  await waitFor(() => expect(window.stopOpenshellSandbox).toHaveBeenCalledWith('shared-name', 'remote-gateway'));
  expect(window.startOpenshellSandbox).not.toHaveBeenCalled();
});

test('starts a stopped sandbox on its gateway', async () => {
  vi.mocked(window.startOpenshellSandbox).mockImplementation(async () => setStorePhase('Starting'));
  render(SandboxActions, { object: { ...sandbox, phase: 'Stopped' } });

  await fireEvent.click(screen.getByRole('button', { name: 'Start sandbox' }));

  await waitFor(() => expect(window.startOpenshellSandbox).toHaveBeenCalledWith('shared-name', 'remote-gateway'));
  expect(window.stopOpenshellSandbox).not.toHaveBeenCalled();
});

test('ignores another start/stop click until the sandbox phase changes', async () => {
  let resolveStop: (() => void) | undefined;
  let stopPromise: Promise<void> | undefined;
  vi.mocked(window.stopOpenshellSandbox).mockImplementation(() => {
    stopPromise = new Promise<void>(resolve => (resolveStop = resolve));
    return stopPromise;
  });
  render(SandboxActions, { object: sandbox });

  const stopButton = screen.getByRole('button', { name: 'Stop sandbox' });
  await fireEvent.click(stopButton);
  expect(within(stopButton).getByLabelText('spinner')).not.toHaveClass('hidden');

  resolveStop?.();
  // the RPC settled, but the gateway has not reported the new phase yet
  await stopPromise;

  await fireEvent.click(stopButton);
  expect(window.stopOpenshellSandbox).toHaveBeenCalledTimes(1);
  expect(within(stopButton).getByLabelText('spinner')).not.toHaveClass('hidden');

  setStorePhase('Stopping');
  await waitFor(() => expect(within(stopButton).getByLabelText('spinner')).toHaveClass('hidden'));
});

test('sets actionError and re-enables the button when start fails', async () => {
  vi.mocked(window.startOpenshellSandbox).mockRejectedValue(new Error('start failed'));
  render(SandboxActions, { object: { ...sandbox, phase: 'Stopped' } });

  await fireEvent.click(screen.getByRole('button', { name: 'Start sandbox' }));

  await waitFor(() =>
    expect(get(allOpenshellSandboxes).find(s => s.id === sandbox.id)?.actionError).toBe('Error: start failed'),
  );
  await waitFor(() => expect(screen.getByRole('button', { name: 'Start sandbox' })).toBeEnabled());
});
