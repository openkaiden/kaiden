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

import { once } from 'node:events';
import { IncomingMessage } from 'node:http';

import {
  type ExecInteractiveSessionControl,
  type ExecStreamEvent,
  OpenShellClient,
  SandboxClient,
} from '@nvidia/openshell-sdk';
import { Container } from 'inversify';
import { assert, beforeEach, expect, test, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { AgentWorkspaceManager } from '/@/plugin/agent-workspace/agent-workspace-manager.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { InteractiveShellCommand } from '/@/plugin/util/shell-command.js';

import { ApiTerminalHandler } from './api-terminal-handler.js';

vi.mock(import('@nvidia/openshell-sdk'));
vi.mock(import('/@/plugin/agent-workspace/agent-workspace-manager.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-sdk-client-manager.js'));

const PTY = '/pty';
const AGENT = '/pty?agent=true';

let wss: WebSocketServer | undefined;

// a WebSocket server handing every connection to the handler, for sandbox ws1 on gateway gw1
async function startServer(): Promise<number> {
  const container = new Container();
  container.bind(OpenshellSdkClientManager).toConstantValue(Object.create(OpenshellSdkClientManager.prototype));
  container.bind(AgentWorkspaceManager).toConstantValue(Object.create(AgentWorkspaceManager.prototype));
  container.bind(InteractiveShellCommand).toConstantValue(['test-shell', '-i']);
  container.bind(ApiTerminalHandler).toSelf();
  const handler = container.get(ApiTerminalHandler);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  wss = server;
  server.on('connection', (ws, request) => {
    if (request.url === AGENT) {
      handler.serveAgent(ws, 'ws1', 'gw1');
    } else {
      handler.servePty(ws, 'ws1', 'gw1');
    }
  });
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return address.port;
}

async function connect(port: number, path: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await once(ws, 'open');
  return ws;
}

// a connected client that stops reading: the server can only queue what it sends
async function connectPaused(port: number, path: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  // 'open' follows 'upgrade' in the same tick: listen to both before awaiting
  const upgraded = once(ws, 'upgrade');
  const opened = once(ws, 'open');
  const [response] = await upgraded;
  assert(response instanceof IncomingMessage);
  response.socket.pause();
  await opened;
  return ws;
}

async function nextMessage(ws: WebSocket): Promise<{ data: Buffer; isBinary: boolean }> {
  const [data, isBinary] = await once(ws, 'message');
  assert(Buffer.isBuffer(data) && typeof isBinary === 'boolean');
  return { data, isBinary };
}

// a promise that never settles: the operation stays in progress for the whole test
function never(): Promise<never> {
  return new Promise<never>(() => {});
}

function fakeExecSession(output?: AsyncIterable<ExecStreamEvent>): {
  session: ExecInteractiveSessionControl;
  exit: (code: number) => void;
} {
  const exited = Promise.withResolvers<number>();
  const session: ExecInteractiveSessionControl = {
    write: vi.fn(),
    resize: vi.fn(),
    close: vi.fn(),
    closeInput: vi.fn(),
    cancel: vi.fn(),
    exitCode: undefined,
    done: exited.promise,
    output:
      output ??
      (async function* (): AsyncGenerator<ExecStreamEvent> {
        yield { stream: 'stdout', data: Buffer.from('hello') };
        yield { type: 'exit', exitCode: await exited.promise };
      })(),
  };
  return { session, exit: exited.resolve };
}

beforeEach(async () => {
  for (const client of wss?.clients ?? []) client.terminate();
  await new Promise(resolve => (wss ? wss.close(resolve) : resolve(undefined)));
  wss = undefined;
  vi.resetAllMocks();
  console.error = vi.fn();
  console.debug = vi.fn();
  console.warn = vi.fn();
  const client: OpenShellClient = Object.assign(Object.create(OpenShellClient.prototype), {
    sandbox: Object.create(SandboxClient.prototype),
  });
  vi.mocked(OpenshellSdkClientManager.prototype.getClient).mockResolvedValue(client);
});

test('pty session queues input sent during setup, clamps sizes and forwards output and exit code', async () => {
  const port = await startServer();
  const { session, exit } = fakeExecSession();
  const execReady = Promise.withResolvers<ExecInteractiveSessionControl>();
  vi.mocked(SandboxClient.prototype.execInteractive).mockReturnValue(execReady.promise);

  const ws = await connect(port, PTY);
  ws.send(JSON.stringify({ command: ['bash', '-l'], cols: 100, rows: 30 }));
  ws.send(Buffer.from('typed early'), { binary: true });
  ws.send(JSON.stringify({ type: 'resize', cols: 5000, rows: 40 }));
  await vi.waitFor(() => expect(SandboxClient.prototype.execInteractive).toHaveBeenCalled());
  const output = nextMessage(ws);
  execReady.resolve(session);

  expect(await output).toEqual({ data: Buffer.from('hello'), isBinary: true });
  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenCalledWith('gw1');
  expect(SandboxClient.prototype.execInteractive).toHaveBeenCalledWith('ws1', ['bash', '-l'], {
    tty: true,
    cols: 100,
    rows: 30,
    signal: expect.any(AbortSignal),
  });
  expect(session.write).toHaveBeenCalledWith(Buffer.from('typed early'));
  expect(session.resize).toHaveBeenCalledWith(80, 40);

  const exitFrame = nextMessage(ws);
  exit(3);
  expect(JSON.parse((await exitFrame).data.toString())).toEqual({ type: 'exit', exitCode: 3 });
  await once(ws, 'close');
});

test('pty session falls back to the interactive shell command and aborts when the client disconnects', async () => {
  const port = await startServer();
  const { session } = fakeExecSession();
  vi.mocked(SandboxClient.prototype.execInteractive).mockResolvedValue(session);

  const ws = await connect(port, PTY);
  const output = nextMessage(ws);
  ws.send(JSON.stringify({ command: [1] }));
  await output;
  ws.close();

  await vi.waitFor(() => expect(session.close).toHaveBeenCalled());
  const signal = vi.mocked(SandboxClient.prototype.execInteractive).mock.calls[0]?.[2]?.signal;
  expect(signal?.aborted).toBe(true);
  expect(SandboxClient.prototype.execInteractive).toHaveBeenCalledWith('ws1', ['test-shell', '-i'], expect.anything());
});

test('pty output stream failing while connected sends an error and closes the socket', async () => {
  const port = await startServer();
  const { session } = fakeExecSession({
    [Symbol.asyncIterator]: (): AsyncIterator<ExecStreamEvent> => ({
      next: () => Promise.reject(new Error('stream broke')),
    }),
  });
  vi.mocked(SandboxClient.prototype.execInteractive).mockResolvedValue(session);

  const ws = await connect(port, PTY);
  const message = nextMessage(ws);
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({}));

  expect(JSON.parse((await message).data.toString())).toEqual({ type: 'error', error: 'Failed: terminal session' });
  await closed;
  expect(console.error).toHaveBeenCalledWith(
    'API server: terminal session on "ws1" (gateway gw1) failed',
    expect.any(Error),
  );
});

test.each([
  { operation: 'write', send: (ws: WebSocket): void => ws.send(Buffer.from('late'), { binary: true }) },
  { operation: 'resize', send: (ws: WebSocket): void => ws.send(JSON.stringify({ type: 'resize', cols: 1, rows: 1 })) },
] as const)('pty $operation after the session input closed sends an error and closes the socket', async ({
  operation,
  send,
}) => {
  const port = await startServer();
  const { session } = fakeExecSession();
  vi.mocked(session[operation]).mockImplementation(() => {
    throw new Error('exec input is closed');
  });
  vi.mocked(SandboxClient.prototype.execInteractive).mockResolvedValue(session);

  const ws = await connect(port, PTY);
  const output = nextMessage(ws);
  ws.send(JSON.stringify({}));
  await output;
  const message = nextMessage(ws);
  const closed = once(ws, 'close');
  send(ws);

  expect(JSON.parse((await message).data.toString())).toEqual({ type: 'error', error: 'Failed: terminal session' });
  await closed;
  expect(console.error).toHaveBeenCalledWith(
    'API server: terminal session on "ws1" (gateway gw1) failed',
    expect.any(Error),
  );
});

test.each([
  {
    step: 'getClient',
    fail: (): unknown =>
      vi.mocked(OpenshellSdkClientManager.prototype.getClient).mockRejectedValue(new Error('no client')),
  },
  {
    step: 'execInteractive',
    fail: (): unknown => vi.mocked(SandboxClient.prototype.execInteractive).mockRejectedValue(new Error('exec failed')),
  },
])('pty $step failing while connected sends an error and closes the socket', async ({ fail }) => {
  const port = await startServer();
  fail();

  const ws = await connect(port, PTY);
  const message = nextMessage(ws);
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({}));

  expect(JSON.parse((await message).data.toString())).toEqual({ type: 'error', error: 'Failed: terminal session' });
  await closed;
  expect(console.error).toHaveBeenCalledWith(
    'API server: terminal session on "ws1" (gateway gw1) failed',
    expect.any(Error),
  );
});

test('pty output stream failing after the client left is logged as a normal end', async () => {
  const port = await startServer();
  const failure = Promise.withResolvers<IteratorResult<ExecStreamEvent>>();
  const { session } = fakeExecSession({
    [Symbol.asyncIterator]: (): AsyncIterator<ExecStreamEvent> => ({ next: () => failure.promise }),
  });
  vi.mocked(SandboxClient.prototype.execInteractive).mockResolvedValue(session);

  const ws = await connect(port, PTY);
  ws.send(JSON.stringify({}));
  await vi.waitFor(() => expect(SandboxClient.prototype.execInteractive).toHaveBeenCalled());
  ws.close();
  await vi.waitFor(() => expect(session.close).toHaveBeenCalled());
  const error = new Error('stream closed');
  failure.reject(error);

  await vi.waitFor(() =>
    expect(console.debug).toHaveBeenCalledWith(
      'API server: terminal session output on "ws1" (gateway gw1) ended after the client left',
      error,
    ),
  );
  expect(console.error).not.toHaveBeenCalled();
});

test('pty output is read only as fast as the client receives it', async () => {
  const port = await startServer();
  let produced = 0;
  const { session } = fakeExecSession(
    (async function* (): AsyncGenerator<ExecStreamEvent> {
      for (; produced < 2000; produced++) yield { stream: 'stdout', data: Buffer.alloc(64 * 1024) };
    })(),
  );
  vi.mocked(SandboxClient.prototype.execInteractive).mockResolvedValue(session);

  const ws = await connectPaused(port, PTY);
  ws.send(JSON.stringify({}));
  await vi.waitFor(() => expect(produced).toBeGreaterThan(0));
  // a reader that ignored backpressure would drain the whole stream in these turns
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));

  expect(produced).toBeLessThan(2000);
});

test('agent output for a client that stopped reading drops that client without stopping the agent', async () => {
  const port = await startServer();
  const terminal = { write: vi.fn(), resize: vi.fn(), detach: vi.fn() };
  const attached = Promise.withResolvers<(content: string) => void>();
  vi.mocked(AgentWorkspaceManager.prototype.attachAgentTerminal).mockImplementation(async (_name, _gw, client) => {
    attached.resolve(client.onData);
    return terminal;
  });

  const ws = await connectPaused(port, AGENT);
  ws.send(JSON.stringify({}));
  const onData = await attached.promise;
  const chunk = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 64; i++) onData(chunk);

  await vi.waitFor(() => expect(terminal.detach).toHaveBeenCalled());
  expect(console.warn).toHaveBeenCalledWith(
    'API server: dropping a client too slow for the agent session on "ws1" (gateway gw1)',
  );
});

test('agent session decodes multibyte input split across frames and detaches on close', async () => {
  const port = await startServer();
  const terminal = { write: vi.fn(), resize: vi.fn(), detach: vi.fn() };
  vi.mocked(AgentWorkspaceManager.prototype.attachAgentTerminal).mockResolvedValue(terminal);

  const ws = await connect(port, AGENT);
  ws.send(JSON.stringify({ cols: 120, rows: 40 }));
  const e = Buffer.from('é');
  ws.send(e.subarray(0, 1), { binary: true });
  ws.send(e.subarray(1), { binary: true });

  await vi.waitFor(() => expect(terminal.write.mock.calls.map(c => c[0]).join('')).toBe('é'));
  expect(terminal.resize).toHaveBeenCalledWith(120, 40);
  expect(AgentWorkspaceManager.prototype.attachAgentTerminal).toHaveBeenCalledWith('ws1', 'gw1', expect.anything());
  ws.close();
  await vi.waitFor(() => expect(terminal.detach).toHaveBeenCalled());
});

test('agent session end sends an exit frame and closes the socket', async () => {
  const port = await startServer();
  const attached = Promise.withResolvers<() => void>();
  vi.mocked(AgentWorkspaceManager.prototype.attachAgentTerminal).mockImplementation(async (_name, _gw, client) => {
    attached.resolve(() => client.onEnd?.());
    return { write: vi.fn(), resize: vi.fn(), detach: vi.fn() };
  });

  const ws = await connect(port, AGENT);
  const message = nextMessage(ws);
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({}));
  (await attached.promise)();

  expect(JSON.parse((await message).data.toString())).toEqual({ type: 'exit' });
  await closed;
});

test('agent attach failing while connected sends an error and closes the socket', async () => {
  const port = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.attachAgentTerminal).mockRejectedValue(new Error('attach failed'));

  const ws = await connect(port, AGENT);
  const message = nextMessage(ws);
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({}));

  expect(JSON.parse((await message).data.toString())).toEqual({ type: 'error', error: 'Failed: agent session' });
  await closed;
  expect(console.error).toHaveBeenCalledWith(
    'API server: agent session on "ws1" (gateway gw1) failed',
    expect.any(Error),
  );
});

test.each([
  'resolves',
  'rejects',
])('agent attach that %s after the client left detaches and is not reported as a failure', async outcome => {
  const port = await startServer();
  const terminal = { write: vi.fn(), resize: vi.fn(), detach: vi.fn() };
  const attached = Promise.withResolvers<typeof terminal>();
  vi.mocked(AgentWorkspaceManager.prototype.attachAgentTerminal).mockReturnValue(attached.promise);

  const ws = await connect(port, AGENT);
  ws.send(JSON.stringify({}));
  await vi.waitFor(() => expect(AgentWorkspaceManager.prototype.attachAgentTerminal).toHaveBeenCalled());
  ws.close();
  // the server has seen the disconnect once its upgraded socket is gone
  await vi.waitFor(() => expect(wss?.clients.size).toBe(0));
  if (outcome === 'resolves') {
    attached.resolve(terminal);
    await vi.waitFor(() => expect(terminal.detach).toHaveBeenCalled());
  } else {
    attached.reject(new Error('attach failed'));
    await vi.waitFor(() =>
      expect(console.debug).toHaveBeenCalledWith(
        'API server: client left while opening agent session on "ws1" (gateway gw1)',
        expect.any(Error),
      ),
    );
  }

  // let a late rejection or #sendError run before asserting that nothing was logged
  await new Promise(resolve => setImmediate(resolve));
  expect(console.error).not.toHaveBeenCalled();
});

test('agent stderr is forwarded as terminal output and keeps the session open', async () => {
  const port = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.attachAgentTerminal).mockImplementation(async (_name, _gw, client) => {
    client.onError?.('warning on stderr');
    return { write: vi.fn(), resize: vi.fn(), detach: vi.fn() };
  });

  const ws = await connect(port, AGENT);
  const message = nextMessage(ws);
  ws.send(JSON.stringify({}));
  expect(await message).toEqual({ data: Buffer.from('warning on stderr'), isBinary: true });
  expect(ws.readyState).toBe(WebSocket.OPEN);
});

test.each([
  'resolves',
  'rejects',
])('pty session opening that %s after the client left is closed and not reported as a failure', async outcome => {
  const port = await startServer();
  const { session } = fakeExecSession();
  // settle only once the server has seen the disconnect, like the SDK honouring the abort signal
  vi.mocked(SandboxClient.prototype.execInteractive).mockImplementation(
    (_name, _command, options) =>
      new Promise((resolve, reject) =>
        options?.signal?.addEventListener('abort', () =>
          outcome === 'resolves' ? resolve(session) : reject(new Error('aborted')),
        ),
      ),
  );

  const ws = await connect(port, PTY);
  ws.send(JSON.stringify({}));
  await vi.waitFor(() => expect(SandboxClient.prototype.execInteractive).toHaveBeenCalled());
  ws.close();

  const signal = vi.mocked(SandboxClient.prototype.execInteractive).mock.calls[0]?.[2]?.signal;
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  if (outcome === 'resolves') {
    await vi.waitFor(() => expect(session.close).toHaveBeenCalled());
  } else {
    await vi.waitFor(() =>
      expect(console.debug).toHaveBeenCalledWith(
        'API server: client left while opening terminal session on "ws1" (gateway gw1)',
        expect.any(Error),
      ),
    );
  }
  // let a late rejection or #sendError run before asserting that nothing was logged
  await new Promise(resolve => setImmediate(resolve));
  expect(console.error).not.toHaveBeenCalled();
});

test('more than 1 MiB of input before the session starts closes the socket', async () => {
  const port = await startServer();
  vi.mocked(SandboxClient.prototype.execInteractive).mockReturnValue(never());
  const ws = await connect(port, PTY);
  const closed = once(ws, 'close');

  ws.send(JSON.stringify({}));
  for (let i = 0; i < 3; i++) ws.send(Buffer.alloc(512 * 1024), { binary: true });

  expect((await closed)[0]).toBe(1009);
});
