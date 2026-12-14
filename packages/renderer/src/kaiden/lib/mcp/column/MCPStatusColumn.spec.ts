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

import type { MCPRemoteServerInfo } from '/@api/mcp/mcp-server-info';

import MCPStatusColumn from './MCPStatusColumn.svelte';

const remoteServer: MCPRemoteServerInfo = {
  id: 'internal:test:remote:0',
  infos: { internalProviderId: 'internal', serverId: 'test', remoteId: 0 },
  name: 'Test MCP',
  description: 'A test server',
  url: 'https://example.com',
  setupType: 'remote',
  tools: {},
};

test.each<{ authState: MCPRemoteServerInfo['authState']; label: string }>([
  { authState: undefined, label: 'Connected' },
  { authState: 'required', label: 'Sign-in required' },
  { authState: 'in-progress', label: 'Signing in' },
])('remote server with authorization state $authState is shown as $label', ({ authState, label }) => {
  render(MCPStatusColumn, { object: { ...remoteServer, status: authState ? 'registered' : undefined, authState } });

  expect(screen.getByText(label)).toBeInTheDocument();
});
