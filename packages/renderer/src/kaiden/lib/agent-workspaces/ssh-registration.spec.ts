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

import { beforeEach, expect, test, vi } from 'vitest';

import { findRegisteredSshHost, registerSshHost, registerSshHostIfRequested } from './ssh-registration';

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(window.installSandboxSshConfig).mockResolvedValue('openshell-workspace.default');
  vi.mocked(window.showMessageBox).mockResolvedValue({ response: 0 });
});

test('does nothing when the user did not request SSH registration', async () => {
  await registerSshHostIfRequested({ requested: false, name: 'workspace', gateway: 'remote-gateway' });

  expect(window.installSandboxSshConfig).not.toHaveBeenCalled();
});

test('registers the workspace as a host on its gateway', async () => {
  await registerSshHostIfRequested({ requested: true, name: 'workspace', gateway: 'remote-gateway' });

  expect(window.installSandboxSshConfig).toHaveBeenCalledWith('workspace', 'remote-gateway');
  expect(window.showMessageBox).not.toHaveBeenCalled();
});

test('reports a registration failure in a warning dialog without rethrowing', async () => {
  vi.mocked(window.installSandboxSshConfig).mockRejectedValue(new Error('ssh config failed'));

  await registerSshHostIfRequested({ requested: true, name: 'workspace', gateway: 'remote-gateway' });

  expect(window.showMessageBox).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'warning',
      message: expect.stringContaining('registering it as an SSH host failed: ssh config failed'),
    }),
  );
});

test('returns the alias a workspace is already registered under', async () => {
  vi.mocked(window.findSandboxSshHost).mockResolvedValue('openshell-workspace.default');

  await expect(findRegisteredSshHost('workspace', 'remote-gateway')).resolves.toBe('openshell-workspace.default');
  expect(window.findSandboxSshHost).toHaveBeenCalledWith('workspace', 'remote-gateway');
});

test('registers a workspace as a host and returns its alias', async () => {
  await expect(registerSshHost('workspace', 'remote-gateway')).resolves.toBe('openshell-workspace.default');

  expect(window.installSandboxSshConfig).toHaveBeenCalledWith('workspace', 'remote-gateway');
  expect(window.showMessageBox).not.toHaveBeenCalled();
});

test('returns no alias and reports a registration failure in a warning dialog', async () => {
  vi.mocked(window.installSandboxSshConfig).mockRejectedValue(new Error('ssh config failed'));

  await expect(registerSshHost('workspace', 'remote-gateway')).resolves.toBeUndefined();

  expect(window.showMessageBox).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'warning',
      message: expect.stringContaining('Registering workspace "workspace" as an SSH host failed: ssh config failed'),
    }),
  );
});
