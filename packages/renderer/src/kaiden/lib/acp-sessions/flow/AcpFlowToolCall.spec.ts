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

import type { AcpFlowToolCallEvent } from '/@api/acp-session-info';

import AcpFlowToolCall from './AcpFlowToolCall.svelte';

beforeEach(() => {
  vi.resetAllMocks();
});

const BASE_TOOL_CALL: AcpFlowToolCallEvent = {
  kind: 'tool_call',
  toolCallId: 'tc-1',
  title: 'Run command',
  status: 'completed',
  timestamp: 1000,
};

test('should render tool call title', () => {
  render(AcpFlowToolCall, { event: BASE_TOOL_CALL, sessionId: 'session-1' });
  expect(screen.getByText('Run command')).toBeInTheDocument();
});

test('should render copy button for command block', () => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    command: 'echo hello',
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const copyButtons = screen.getAllByRole('button', { name: 'Copy to clipboard' });
  expect(copyButtons.length).toBeGreaterThanOrEqual(1);
});

test('should copy command text to clipboard on click', async () => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    command: 'echo hello',
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const copyButtons = screen.getAllByRole('button', { name: 'Copy to clipboard' });
  await fireEvent.click(copyButtons[0]!);
  expect(window.clipboardWriteText).toHaveBeenCalledWith('echo hello');
});

test('should render copy button for short output', () => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    content: 'Output text',
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const copyButtons = screen.getAllByRole('button', { name: 'Copy to clipboard' });
  expect(copyButtons.length).toBeGreaterThanOrEqual(1);
});

test('should render both command and output copy buttons', async () => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    command: 'echo hello',
    content: 'hello',
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const copyButtons = screen.getAllByRole('button', { name: 'Copy to clipboard' });
  expect(copyButtons.length).toBe(2);

  await fireEvent.click(copyButtons[0]!);
  expect(window.clipboardWriteText).toHaveBeenCalledWith('echo hello');

  await fireEvent.click(copyButtons[1]!);
  expect(window.clipboardWriteText).toHaveBeenCalledWith('hello');
});

test('should not render copy buttons when no command and no output', () => {
  render(AcpFlowToolCall, { event: BASE_TOOL_CALL, sessionId: 'session-1' });
  expect(screen.queryByRole('button', { name: 'Copy to clipboard' })).not.toBeInTheDocument();
});

test('should render exactly one copy button for output without command', () => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    content: 'some output',
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const copyButtons = screen.getAllByRole('button', { name: 'Copy to clipboard' });
  expect(copyButtons.length).toBe(1);
});

test.each([
  { label: 'short output', content: 'SHELL=/bin/bash\nHOME=/home/user\nPATH=/usr/bin', expand: false },
  {
    label: 'expanded long output',
    content: Array.from({ length: 10 }, (_, i) => `LINE_${i}=value${i}`).join('\n'),
    expand: true,
  },
])('should preserve newlines in $label', async ({ content, expand }) => {
  const event: AcpFlowToolCallEvent = { ...BASE_TOOL_CALL, content };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  if (expand) {
    await fireEvent.click(screen.getByRole('button', { name: /Output/ }));
  }
  const output = screen.getByRole('log');
  expect(output).toHaveClass('whitespace-pre-wrap');
  expect(output.textContent).toContain(content);
});

test.each<{ agent: string; event: AcpFlowToolCallEvent }>([
  {
    agent: 'Claude',
    event: {
      ...BASE_TOOL_CALL,
      title: 'Read /src/a.ts',
      toolName: 'Read',
      toolKind: 'read',
      locations: [{ path: '/src/a.ts', line: 1 }],
    },
  },
  {
    agent: 'Gemini',
    event: {
      ...BASE_TOOL_CALL,
      title: 'src/a.ts',
      toolKind: 'read',
      locations: [{ path: '/src/a.ts', line: 1 }],
    },
  },
])('should list the files read by a $agent tool call', ({ event }) => {
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const files = screen.getByRole('list', { name: 'Files' });
  expect(files).toHaveTextContent('/src/a.ts:1');
});

test('should render locations without line numbers', () => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    locations: [{ path: '/src/a.ts' }, { path: '/src/b.ts' }],
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const items = screen.getAllByRole('listitem');
  expect(items.map(item => item.textContent)).toEqual(['/src/a.ts', '/src/b.ts']);
});

test('should not render the files list when there are no locations', () => {
  render(AcpFlowToolCall, { event: { ...BASE_TOOL_CALL, locations: [] }, sessionId: 'session-1' });
  expect(screen.queryByRole('list', { name: 'Files' })).not.toBeInTheDocument();
});

test.each<{ label: string; event: AcpFlowToolCallEvent; badge: string | undefined }>([
  { label: 'tool name', event: { ...BASE_TOOL_CALL, toolName: 'Bash', toolKind: 'execute' }, badge: 'Bash' },
  { label: 'tool kind without tool name', event: { ...BASE_TOOL_CALL, toolKind: 'execute' }, badge: 'execute' },
  { label: 'other tool kind', event: { ...BASE_TOOL_CALL, toolKind: 'other' }, badge: undefined },
])('should render badge from $label', ({ event, badge }) => {
  const { container } = render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  const badgeElement = container.querySelector('span.rounded');
  expect(badgeElement?.textContent?.trim()).toBe(badge);
});

test.each<{ status: AcpFlowToolCallEvent['status']; title: string }>([
  { status: 'completed', title: 'Completed' },
  { status: 'error', title: 'Failed' },
  { status: 'running', title: 'Running' },
])('should expose $status result of a command', ({ status, title }) => {
  const event: AcpFlowToolCallEvent = {
    ...BASE_TOOL_CALL,
    status,
    toolKind: 'execute',
    command: 'ls -la',
    content: 'file-a',
  };
  render(AcpFlowToolCall, { event, sessionId: 'session-1' });
  expect(screen.getByTitle(title)).toBeInTheDocument();
  expect(screen.getByText('ls -la')).toBeInTheDocument();
});
