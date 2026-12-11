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
import { router } from 'tinro';
import { beforeEach, expect, test, vi } from 'vitest';

import { mcpRegistriesServerInfos } from '/@/kaiden/stores/mcp-registry-servers';

import MCPRegistryCreateFromRegistryForm from './MCPRegistryCreateFromRegistryForm.svelte';

vi.mock(import('tinro'));

const REMOTE_URL = 'https://example.com/mcp';

beforeEach(() => {
  vi.resetAllMocks();
  mcpRegistriesServerInfos.set([
    {
      serverId: 'test',
      name: 'Test MCP',
      description: 'A test server',
      version: '1.0.0',
      isValidSchema: true,
      remotes: [{ type: 'streamable-http', url: REMOTE_URL }],
    },
  ]);
});

test('cancel aborts the sign-in of a connection in progress', async () => {
  // the connection waits for the user to sign in in the browser
  vi.mocked(window.setupMCP).mockReturnValue(new Promise(() => {}));
  render(MCPRegistryCreateFromRegistryForm, { serverId: 'test' });

  await fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  await vi.waitFor(() => expect(router.goto).toHaveBeenCalledWith('/preferences/mcps?tab=INSTALL'));
  expect(window.cancelMcpServerSignIn).toHaveBeenCalledWith(REMOTE_URL);
});

test('cancel only closes the form when no connection is in progress', async () => {
  render(MCPRegistryCreateFromRegistryForm, { serverId: 'test' });

  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  await vi.waitFor(() => expect(router.goto).toHaveBeenCalledWith('/preferences/mcps?tab=INSTALL'));
  expect(window.cancelMcpServerSignIn).not.toHaveBeenCalled();
});

test('header close aborts the sign-in of a connection in progress', async () => {
  vi.mocked(window.setupMCP).mockReturnValue(new Promise(() => {}));
  render(MCPRegistryCreateFromRegistryForm, { serverId: 'test' });

  await fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Close' }));

  await vi.waitFor(() => expect(router.goto).toHaveBeenCalledWith('/preferences/mcps?tab=READY'));
  expect(window.cancelMcpServerSignIn).toHaveBeenCalledWith(REMOTE_URL);
});

test('the form still closes when cancelling the sign-in fails', async () => {
  vi.mocked(window.setupMCP).mockReturnValue(new Promise(() => {}));
  vi.mocked(window.cancelMcpServerSignIn).mockRejectedValue(new Error('cancel failed'));
  render(MCPRegistryCreateFromRegistryForm, { serverId: 'test' });

  await fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  await vi.waitFor(() => expect(router.goto).toHaveBeenCalledWith('/preferences/mcps?tab=INSTALL'));
});
