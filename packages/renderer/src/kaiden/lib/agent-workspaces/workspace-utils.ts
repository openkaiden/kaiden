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

import { allOpenshellSandboxes, type SandboxInfoWithGateway } from '/@/kaiden/stores/openshell-sandboxes';
import { AGENT_LABEL, type SandboxPhase } from '/@api/openshell-gateway-info';

export const ACTIVE_GROUP_LABEL = 'Active';
export const STOPPED_GROUP_LABEL = 'Stopped';

/** only a ready sandbox accepts attachments: its terminals and its agent session live in the sandbox */
export function isSandboxReady(phase: SandboxPhase): boolean {
  return phase === 'Ready';
}

export function isActiveWorkspace(sandbox: SandboxInfoWithGateway): boolean {
  return isSandboxReady(sandbox.phase);
}

export function getReferenceTime(sandbox: SandboxInfoWithGateway): string | undefined {
  return sandbox.created_at;
}

export function getAgentId(sandbox?: SandboxInfoWithGateway): string | undefined {
  return sandbox?.labels?.[AGENT_LABEL];
}

export type SandboxRunAction = 'start' | 'stop';

const SANDBOX_TRANSITIONAL_PHASES: ReadonlyArray<SandboxPhase> = [
  'Provisioning',
  'Starting',
  'Stopping',
  'Deleting',
  'Suspending',
];

// action offered by the start/stop toggle: stop while the sandbox runs (or is stopping), start otherwise
export function getSandboxRunAction(phase: SandboxPhase): SandboxRunAction {
  return isSandboxReady(phase) || phase === 'Stopping' ? 'stop' : 'start';
}

// Suspended and Completed sandboxes rest in a state start/stop cannot leave: they can only be removed
export function isSandboxRunActionEnabled(phase: SandboxPhase): boolean {
  return isSandboxReady(phase) || phase === 'Stopped';
}

export function isSandboxTransitioning(phase: SandboxPhase): boolean {
  return SANDBOX_TRANSITIONAL_PHASES.includes(phase);
}

export async function runSandboxAction(sandbox: SandboxInfoWithGateway, action: SandboxRunAction): Promise<void> {
  if (action === 'stop') {
    await window.stopOpenshellSandbox(sandbox.name, sandbox.gatewayName);
  } else {
    await window.startOpenshellSandbox(sandbox.name, sandbox.gatewayName);
  }
}

/**
 * Runs the action offered for the sandbox and resolves once the gateway reports the new phase.
 * `setPending` brackets the whole operation so callers can keep their actions disabled until then.
 */
export async function startOrStopSandbox(
  sandbox: SandboxInfoWithGateway,
  phase: SandboxPhase,
  setPending: (pending: boolean) => void,
): Promise<void> {
  setPending(true);
  try {
    await runSandboxAction(sandbox, getSandboxRunAction(phase));
    await waitForSandboxPhaseChange(sandbox.id, phase);
  } finally {
    setPending(false);
  }
}

// safety net: a sandbox that never leaves its phase must not keep the actions disabled forever
const SANDBOX_PHASE_CHANGE_TIMEOUT_MS = 15_000;

/**
 * The gateway only reports the new phase once it picked the start/stop request up, which can happen
 * after the RPC returned. Resolve when the sandbox leaves the phase it had when the action was
 * requested, so callers keep showing progress until the transition is actually visible.
 */
export function waitForSandboxPhaseChange(
  sandboxId: string,
  previousPhase: SandboxPhase,
  timeoutMs: number = SANDBOX_PHASE_CHANGE_TIMEOUT_MS,
): Promise<void> {
  const phaseHasChanged = (sandboxes: readonly SandboxInfoWithGateway[]): boolean =>
    sandboxes.find(sandbox => sandbox.id === sandboxId)?.phase !== previousPhase;

  if (phaseHasChanged(get(allOpenshellSandboxes))) {
    return Promise.resolve();
  }

  return new Promise<void>(resolve => {
    const finish = (): void => {
      clearTimeout(timeout);
      unsubscribe();
      resolve();
    };

    const timeout = setTimeout(() => {
      console.debug(
        `[agent-workspaces] sandbox "${sandboxId}" is still in phase "${previousPhase}" after ${timeoutMs}ms, re-enabling its actions`,
      );
      finish();
    }, timeoutMs);
    const unsubscribe = allOpenshellSandboxes.subscribe(sandboxes => {
      if (phaseHasChanged(sandboxes)) {
        finish();
      }
    });
  });
}
