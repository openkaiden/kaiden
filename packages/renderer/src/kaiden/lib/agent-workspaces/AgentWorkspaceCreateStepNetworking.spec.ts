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
import { beforeEach, expect, test, vi } from 'vitest';

import AgentWorkspaceCreateStepNetworking from './AgentWorkspaceCreateStepNetworking.svelte';

const defaultProps = {
  selectedNetwork: 'registries',
  customHosts: ['registry.npmjs.org'],
  onAddCustomHost: vi.fn(),
  onRemoveCustomHost: vi.fn(),
  onUpdateCustomHost: vi.fn(),
  hostPresetItems: [{ id: 'github', name: 'GitHub' }],
};

beforeEach(() => {
  vi.resetAllMocks();
});

test.each(['blocked', 'registries'])('Expect host presets shown in %s mode', selectedNetwork => {
  render(AgentWorkspaceCreateStepNetworking, { ...defaultProps, selectedNetwork });

  expect(screen.getByText('Host Presets')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'GitHub' })).toBeInTheDocument();
});

test.each(['open', 'agent_mode'])('Expect host presets hidden in %s mode', selectedNetwork => {
  render(AgentWorkspaceCreateStepNetworking, { ...defaultProps, selectedNetwork });

  expect(screen.queryByText('Host Presets')).not.toBeInTheDocument();
});

test.each([undefined, []])('Expect host presets hidden when the list of presets is %j', hostPresetItems => {
  render(AgentWorkspaceCreateStepNetworking, { ...defaultProps, hostPresetItems });

  expect(screen.queryByText('Host Presets')).not.toBeInTheDocument();
});
