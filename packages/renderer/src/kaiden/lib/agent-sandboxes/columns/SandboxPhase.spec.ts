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

import { render, screen } from '@testing-library/svelte';
import { expect, test } from 'vitest';

import type { SandboxInfoWithGateway } from '/@/kaiden/stores/openshell-sandboxes';

import SandboxPhase from './SandboxPhase.svelte';

const sandbox: SandboxInfoWithGateway = {
  id: 'sandbox-1',
  name: 'my-sandbox',
  phase: 'Ready',
  gatewayName: 'remote-gateway',
};

test('shows Running for a Ready sandbox', () => {
  render(SandboxPhase, { object: sandbox });

  expect(screen.getByText('Running')).toBeInTheDocument();
});

test('shows Stopping while a stop request is pending', () => {
  render(SandboxPhase, { object: { ...sandbox, pendingAction: 'stop' } });

  expect(screen.getByText('Stopping')).toBeInTheDocument();
});

test('shows Starting while a start request is pending', () => {
  render(SandboxPhase, { object: { ...sandbox, phase: 'Stopped', pendingAction: 'start' } });

  expect(screen.getByText('Starting')).toBeInTheDocument();
});
