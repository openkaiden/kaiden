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
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { IncomingMessage, request, type Server } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import type { Configuration } from '@openkaiden/api';
import { createValidator, spec as openApiSpec } from '@openkaiden/api-server-openapi-spec';
import { Container, injectable, injectFromBase } from 'inversify';
import { assert, beforeEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';

import { AgentWorkspaceManager } from '/@/plugin/agent-workspace/agent-workspace-manager.js';
import { ApiTerminalHandler } from '/@/plugin/api-server/api-terminal-handler.js';
import { ConfigurationRegistry } from '/@/plugin/configuration-registry.js';
import { Directories } from '/@/plugin/directories.js';
import { LegacyDirectories } from '/@/plugin/directories-legacy.js';
import { Emitter } from '/@/plugin/events/emitter.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { ApiServerSettings } from '/@api/api-server-settings.js';
import { type IConfigurationChangeEvent, IConfigurationRegistry } from '/@api/configuration/models.js';
import type { GatewayInfo, GatewaySandboxes } from '/@api/openshell-gateway-info.js';

import { ApiServer } from './api-server.js';

vi.mock(import('/@/plugin/agent-workspace/agent-workspace-manager.js'));
vi.mock(import('/@/plugin/configuration-registry.js'));
vi.mock(import('/@/plugin/directories-legacy.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-gateway-state-manager.js'));
vi.mock(import('/@/plugin/api-server/api-terminal-handler.js'));

@injectable()
@injectFromBase()
class TestApiServer extends ApiServer {
  static get portFilename(): string {
    return this.PORT_FILENAME;
  }

  get httpServer(): Server | undefined {
    return this.server;
  }

  // resolves once the pending start/stop transitions are done
  get settled(): Promise<void> {
    return this.transitions;
  }
}

const gateway1: GatewayInfo = { name: 'gw1', endpoint: 'http://localhost:1', canStop: false, canStart: false };
const gateway2: GatewayInfo = { name: 'gw2', endpoint: 'http://localhost:2', canStop: false, canStart: false };

let configuration: Configuration;
let configurationChanged: Emitter<IConfigurationChangeEvent>;
let dataDir: string | undefined;
let apiServer: TestApiServer | undefined;

function newApiServer(directory: string): TestApiServer {
  const container = new Container();
  vi.mocked(LegacyDirectories.prototype.getDataDirectory).mockReturnValue(directory);
  container.bind(Directories).toConstantValue(Object.create(LegacyDirectories.prototype));
  container.bind(AgentWorkspaceManager).toConstantValue(Object.create(AgentWorkspaceManager.prototype));
  container.bind(OpenshellGatewayStateManager).toConstantValue(Object.create(OpenshellGatewayStateManager.prototype));
  container.bind(ApiTerminalHandler).toConstantValue(Object.create(ApiTerminalHandler.prototype));
  container.bind(IConfigurationRegistry).toConstantValue(
    Object.assign(Object.create(ConfigurationRegistry.prototype), {
      onDidChangeConfiguration: configurationChanged.event,
    }),
  );
  container.bind(TestApiServer).toSelf().inSingletonScope();
  // getting it runs the @postConstruct init
  return container.get(TestApiServer);
}

async function startServer(): Promise<{ port: number; token: string; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'api-server-'));
  dataDir = directory;
  apiServer = newApiServer(directory);
  await apiServer.settled;
  const [port, token] = (await readFile(join(directory, TestApiServer.portFilename), 'utf-8')).split('\n');
  return { port: Number(port), token: token ?? '', directory };
}

function call(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let body = '';
      res.on('data', chunk => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function connect(port: number, token: string, path: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  await once(ws, 'open');
  return ws;
}

function upgradeStatus(port: number, path: string, headers: Record<string, string>): Promise<number | undefined> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  return new Promise(resolve => {
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => resolve(undefined));
  });
}

// an authorized upgrade on an in-memory socket, for targets and socket errors the ws client cannot produce
function emitUpgrade(port: number, token: string, url: string): PassThrough {
  const socket = new PassThrough();
  const req = Object.assign(new IncomingMessage(new Socket()), {
    url,
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
  });
  apiServer?.httpServer?.emit('upgrade', req, socket, Buffer.alloc(0));
  return socket;
}

const PTY = '/api/gateways/gw1/sandboxes/ws1/pty';
const AGENT = `${PTY}?agent=true`;

function sandboxes(gateway: GatewayInfo, ...names: string[]): GatewaySandboxes {
  return { gateway, sandboxes: names.map(name => ({ id: `id-${name}`, name, phase: 'Ready' })) };
}

beforeEach(async () => {
  await apiServer?.dispose();
  apiServer = undefined;
  if (dataDir) {
    await rm(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  }
  vi.resetAllMocks();
  console.error = vi.fn();
  console.warn = vi.fn();
  console.debug = vi.fn();
  configuration = { get: vi.fn(), has: vi.fn(), update: vi.fn() };
  configurationChanged = new Emitter<IConfigurationChangeEvent>();
  vi.mocked(configuration.get).mockReturnValue(true);
  vi.mocked(ConfigurationRegistry.prototype.getConfiguration).mockReturnValue(configuration);
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockResolvedValue([sandboxes(gateway1, 'ws1')]);
  vi.mocked(OpenshellGatewayStateManager.prototype.listGateways).mockReturnValue([gateway1, gateway2]);
});

test('does not listen when disabled', async () => {
  vi.mocked(configuration.get).mockReturnValue(false);
  const directory = await mkdtemp(join(tmpdir(), 'api-server-'));
  dataDir = directory;
  apiServer = newApiServer(directory);

  await apiServer.settled;

  expect(ConfigurationRegistry.prototype.registerConfigurations).toHaveBeenCalled();
  expect(apiServer.httpServer).toBeUndefined();
  await expect(stat(join(directory, TestApiServer.portFilename))).rejects.toThrow('ENOENT');
});

function toggle(enabled: boolean): void {
  vi.mocked(configuration.get).mockReturnValue(enabled);
  configurationChanged.fire({
    key: `${ApiServerSettings.SectionName}.${ApiServerSettings.Enabled}`,
    value: enabled,
    scope: 'DEFAULT',
  });
}

test('stops when the setting is turned off and starts again when turned on', async () => {
  const { port, directory } = await startServer();
  const portFile = join(directory, TestApiServer.portFilename);

  toggle(false);
  await vi.waitFor(() => expect(apiServer?.httpServer).toBeUndefined());
  await expect(stat(portFile)).rejects.toThrow('ENOENT');
  await expect(call(port, 'GET', '/api/gateways', {})).rejects.toThrow('ECONNREFUSED');

  toggle(true);
  // the file can exist before its content is written: read it and call the server on each attempt
  await vi.waitFor(async () => {
    const [newPort, newToken] = (await readFile(portFile, 'utf-8')).split('\n');
    expect((await call(Number(newPort), 'GET', '/api/gateways', { authorization: `Bearer ${newToken}` })).status).toBe(
      200,
    );
  });
});

test('ignores changes of other settings', async () => {
  await startServer();
  vi.mocked(configuration.get).mockReturnValue(false);
  configurationChanged.fire({ key: 'other.setting', value: false, scope: 'DEFAULT' });

  // the listener checks the key synchronously: an unrelated change never re-reads the setting
  expect(ConfigurationRegistry.prototype.getConfiguration).toHaveBeenCalledTimes(1);
  expect(apiServer?.httpServer?.listening).toBe(true);
});

test('dispose stops listening to setting changes', async () => {
  vi.mocked(configuration.get).mockReturnValue(false);
  const directory = await mkdtemp(join(tmpdir(), 'api-server-'));
  dataDir = directory;
  apiServer = newApiServer(directory);
  await apiServer.dispose();

  toggle(true);

  expect(apiServer.httpServer).toBeUndefined();
  expect(ConfigurationRegistry.prototype.getConfiguration).toHaveBeenCalledTimes(1);
});

test('writes a port file with port and token', async () => {
  const { port, token } = await startServer();
  expect(port).toBeGreaterThan(0);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
});

// Windows ignores the mode: the file gets the ACL inherited from the user data directory
test.skipIf(process.platform === 'win32')('the port file is readable by its owner only', async () => {
  const { directory } = await startServer();
  expect((await stat(join(directory, TestApiServer.portFilename))).mode & 0o777).toBe(0o600);
});

test('answers unknown routes with a JSON 404', async () => {
  const { port, token } = await startServer();

  const res = await call(port, 'GET', '/api/unknown', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(404);
  expect(JSON.parse(res.body)).toEqual({ error: 'Not found' });
});

test('answers a malformed percent-encoding with a JSON 400 and logs the error', async () => {
  const { port, token } = await startServer();

  const res = await call(port, 'DELETE', '/api/gateways/gw1/sandboxes/%E0', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(400);
  expect(JSON.parse(res.body)).toEqual({ error: 'Bad request' });
  expect(console.error).toHaveBeenCalledWith('API server: request failed', expect.any(URIError));
  expect(AgentWorkspaceManager.prototype.deleteOpenshellSandbox).not.toHaveBeenCalled();
});

test('rejects requests without the token, with an Origin or with a foreign Host', async () => {
  const { port, token } = await startServer();
  const auth = { authorization: `Bearer ${token}` };
  expect(await call(port, 'GET', '/api/gateways', {})).toEqual({
    status: 401,
    body: JSON.stringify({ error: 'Unauthorized' }),
  });
  expect((await call(port, 'GET', '/api/gateways', { authorization: 'Bearer wrong' })).status).toBe(401);
  expect((await call(port, 'GET', '/api/gateways', { ...auth, origin: 'https://evil.test' })).status).toBe(401);
  expect((await call(port, 'GET', '/api/gateways', { ...auth, host: `evil.test:${port}` })).status).toBe(401);
  expect(OpenshellGatewayStateManager.prototype.listGateways).not.toHaveBeenCalled();
});

test('accepts localhost as Host', async () => {
  const { port, token } = await startServer();
  const res = await call(port, 'GET', '/api/gateways', {
    authorization: `Bearer ${token}`,
    host: `localhost:${port}`,
  });
  expect(res.status).toBe(200);
});

test('lists the gateways', async () => {
  const { port, token } = await startServer();

  const res = await call(port, 'GET', '/api/gateways', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(200);
  expect(JSON.parse(res.body)).toEqual([{ name: 'gw1' }, { name: 'gw2' }]);
});

test('answers HEAD on a GET route', async () => {
  const { port, token } = await startServer();

  const res = await call(port, 'HEAD', '/api/gateways', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(200);
  expect(res.body).toBe('');
});

test('has no sandbox route without a gateway', async () => {
  const { port, token } = await startServer();

  const res = await call(port, 'GET', '/api/sandboxes', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(404);
  expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).not.toHaveBeenCalled();
});

test('maps the Kaiden sandboxes of a gateway', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockResolvedValue([
    {
      gateway: gateway1,
      sandboxes: [
        {
          id: 'id1',
          name: 'ws1',
          phase: 'Ready',
          resource_version: 3,
          labels: { 'ai.openkaiden.kaiden.workspace': 'encoded' },
          sourcePath: '/home/user/project',
        },
      ],
    },
  ]);

  const res = await call(port, 'GET', '/api/gateways/gw1/sandboxes', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(200);
  expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).toHaveBeenCalledWith('gw1');
  expect(JSON.parse(res.body)).toEqual([
    {
      id: 'id1',
      name: 'ws1',
      phase: 'Ready',
      labels: { 'ai.openkaiden.kaiden.workspace': 'encoded' },
      resourceVersion: 3,
      sourcePath: '/home/user/project',
      gateway: 'gw1',
    },
  ]);
});

test('lists the Kaiden sandboxes of one gateway', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockResolvedValue([sandboxes(gateway2, 'ws2')]);

  const res = await call(port, 'GET', '/api/gateways/gw2/sandboxes', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(200);
  expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).toHaveBeenCalledWith('gw2');
  expect(JSON.parse(res.body)).toEqual([{ id: 'id-ws2', name: 'ws2', phase: 'Ready', labels: {}, gateway: 'gw2' }]);
});

test('a failing list returns 500 without leaking internal errors', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockRejectedValue(
    new Error('secret internal detail'),
  );

  const res = await call(port, 'GET', '/api/gateways/gw1/sandboxes', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(500);
  expect(res.body).not.toContain('secret internal detail');
  expect(console.error).toHaveBeenCalledWith('API server: listSandboxes failed', expect.any(Error));
});

test('deletes a sandbox on the gateway of the path', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockResolvedValue([sandboxes(gateway2, 'ws1')]);

  const res = await call(port, 'DELETE', '/api/gateways/gw2/sandboxes/ws1', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(200);
  expect(JSON.parse(res.body)).toEqual({ deleted: true });
  expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).toHaveBeenCalledWith('gw2');
  expect(AgentWorkspaceManager.prototype.deleteOpenshellSandbox).toHaveBeenCalledWith('ws1', 'gw2');
});

test('does not delete a sandbox unknown to Kaiden on that gateway', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockResolvedValue([]);

  const res = await call(port, 'DELETE', '/api/gateways/gw2/sandboxes/ws1', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(404);
  expect(JSON.parse(res.body)).toEqual({ error: 'Sandbox not found' });
  expect(AgentWorkspaceManager.prototype.deleteOpenshellSandbox).not.toHaveBeenCalled();
});

test.each([
  { method: 'DELETE', path: '/api/gateways/gw1/sandboxes/a%20b' },
  { method: 'DELETE', path: '/api/gateways/a%20b/sandboxes/ws1' },
  { method: 'GET', path: '/api/gateways/a%20b/sandboxes' },
])('rejects invalid names on $method $path', async ({ method, path }) => {
  const { port, token } = await startServer();

  const res = await call(port, method, path, { authorization: `Bearer ${token}` });

  expect(res.status).toBe(400);
  expect(JSON.parse(res.body)).toEqual({ error: 'Invalid path parameter' });
  expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).not.toHaveBeenCalled();
  expect(AgentWorkspaceManager.prototype.deleteOpenshellSandbox).not.toHaveBeenCalled();
});

test('a failing delete returns 500 without leaking internal errors', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.deleteOpenshellSandbox).mockRejectedValue(
    new Error('secret internal detail'),
  );

  const res = await call(port, 'DELETE', '/api/gateways/gw1/sandboxes/ws1', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(500);
  expect(res.body).not.toContain('secret internal detail');
  expect(console.error).toHaveBeenCalledWith('API server: deleteSandbox failed', expect.any(Error));
});

test.each([
  { title: 'without the token', path: PTY, auth: false, status: 401 },
  { title: 'on an unknown path', path: '/api/gateways/gw1/sandboxes/ws1/shell', auth: true, status: 404 },
  { title: 'with an invalid sandbox name', path: '/api/gateways/gw1/sandboxes/a%20b/pty', auth: true, status: 400 },
  { title: 'with an invalid gateway name', path: '/api/gateways/a%20b/sandboxes/ws1/pty', auth: true, status: 400 },
  { title: 'for a sandbox unknown to Kaiden', path: '/api/gateways/gw1/sandboxes/other/pty', auth: true, status: 404 },
])('rejects websocket upgrades $title', async ({ path, auth, status }) => {
  const { port, token } = await startServer();
  expect(await upgradeStatus(port, path, auth ? { authorization: `Bearer ${token}` } : {})).toBe(status);
  expect(ApiTerminalHandler.prototype.servePty).not.toHaveBeenCalled();
  expect(ApiTerminalHandler.prototype.serveAgent).not.toHaveBeenCalled();
});

test.each([
  { path: PTY, served: 'servePty', other: 'serveAgent' },
  { path: AGENT, served: 'serveAgent', other: 'servePty' },
  { path: `${PTY}?agent=false`, served: 'servePty', other: 'serveAgent' },
] as const)('hands the upgraded socket of $path to $served', async ({ path, served, other }) => {
  const { port, token } = await startServer();
  const ws = await connect(port, token, path);
  await vi.waitFor(() =>
    expect(ApiTerminalHandler.prototype[served]).toHaveBeenCalledWith(expect.anything(), 'ws1', 'gw1'),
  );
  expect(vi.mocked(ApiTerminalHandler.prototype[served]).mock.calls[0]?.[0].readyState).toBe(ws.OPEN);
  expect(ApiTerminalHandler.prototype[other]).not.toHaveBeenCalled();
});

test('looks up the sandbox on the gateway of the path before the upgrade', async () => {
  const { port, token } = await startServer();
  await connect(port, token, PTY);
  expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).toHaveBeenCalledWith('gw1');
});

test('logs a path segment that is not valid percent-encoding and rejects the upgrade', async () => {
  const { port, token } = await startServer();

  expect(await upgradeStatus(port, '/api/gateways/gw1/sandboxes/%E0/pty', { authorization: `Bearer ${token}` })).toBe(
    400,
  );
  expect(console.debug).toHaveBeenCalledWith('API server: invalid path segment "%E0"', expect.any(URIError));
});

test('a failing sandbox lookup rejects the upgrade with 500 and logs the error', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockRejectedValue(new Error('gateway down'));

  expect(await upgradeStatus(port, PTY, { authorization: `Bearer ${token}` })).toBe(500);
  expect(console.error).toHaveBeenCalledWith(
    'API server: failed to look up sandbox "ws1" on gateway "gw1"',
    expect.any(Error),
  );
});

test('dispose during a sandbox lookup closes the pending upgrade and opens no terminal', async () => {
  const { port, token } = await startServer();
  const lookup = Promise.withResolvers<GatewaySandboxes[]>();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockReturnValue(lookup.promise);

  const status = upgradeStatus(port, AGENT, { authorization: `Bearer ${token}` });
  await vi.waitFor(() => expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).toHaveBeenCalled());
  await apiServer?.dispose();
  // the client sees its connection dropped, not an upgrade
  expect(await status).toBeUndefined();
  lookup.resolve([sandboxes(gateway1, 'ws1')]);

  // let the resolved lookup run before asserting that nothing was upgraded
  await new Promise(resolve => setImmediate(resolve));
  expect(ApiTerminalHandler.prototype.serveAgent).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

test('an upgrade failing before the sandbox lookup destroys the socket and logs the error', async () => {
  const { port, token } = await startServer();

  const socket = emitUpgrade(port, token, 'http://[');

  await vi.waitFor(() => expect(socket.destroyed).toBe(true));
  expect(console.error).toHaveBeenCalledWith('API server: websocket upgrade failed', expect.any(TypeError));
});

test('a rejected upgrade answers its status, then destroys the socket even if the client keeps its side open', async () => {
  const { port } = await startServer();

  const socket = emitUpgrade(port, 'wrong-token', PTY);

  await vi.waitFor(() => expect(socket.destroyed).toBe(true));
  expect(String(socket.read())).toBe('HTTP/1.1 401 Unauthorized\r\n\r\n');
});

test('a socket error during a sandbox lookup is logged and opens no terminal', async () => {
  const { port, token } = await startServer();
  const lookup = Promise.withResolvers<GatewaySandboxes[]>();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockReturnValue(lookup.promise);

  const socket = emitUpgrade(port, token, PTY);
  await vi.waitFor(() => expect(AgentWorkspaceManager.prototype.listOpenshellSandboxes).toHaveBeenCalled());
  const reset = new Error('read ECONNRESET');
  socket.destroy(reset);
  await vi.waitFor(() => expect(console.debug).toHaveBeenCalledWith('API server: upgrade socket error', reset));
  lookup.resolve([sandboxes(gateway1, 'ws1')]);

  // let the resolved lookup run before asserting that nothing was upgraded
  await new Promise(resolve => setImmediate(resolve));
  expect(ApiTerminalHandler.prototype.servePty).not.toHaveBeenCalled();
});

test('a frame larger than 1 MiB closes the socket', async () => {
  const { port, token } = await startServer();
  const ws = await connect(port, token, PTY);
  const closed = once(ws, 'close');

  ws.send(Buffer.alloc(1024 * 1024 + 1), { binary: true });

  expect((await closed)[0]).toBe(1009);
});

test('a protocol error on a websocket does not crash the server', async () => {
  const { port, token } = await startServer();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${PTY}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  // 'open' follows 'upgrade' in the same tick: listen to both before awaiting
  const upgraded = once(ws, 'upgrade');
  const opened = once(ws, 'open');
  const [response] = await upgraded;
  assert(response instanceof IncomingMessage);
  await opened;
  const closed = once(ws, 'close');
  // masked frame with reserved opcode 0x3: the server must reject it through the websocket 'error' event
  response.socket.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0]));
  await closed;

  expect((await call(port, 'GET', '/api/gateways', { authorization: `Bearer ${token}` })).status).toBe(200);
});

test('dispose closes open websockets and removes the port file', async () => {
  const { port, token, directory } = await startServer();
  const ws = await connect(port, token, PTY);

  const closed = once(ws, 'close');
  await apiServer?.dispose();
  await closed;

  await expect(stat(join(directory, TestApiServer.portFilename))).rejects.toThrow('ENOENT');
});

test('dispose stops listening and removes the port file', async () => {
  const { port, token, directory } = await startServer();

  await apiServer?.dispose();

  await expect(stat(join(directory, TestApiServer.portFilename))).rejects.toThrow('ENOENT');
  await expect(call(port, 'GET', '/api/gateways', { authorization: `Bearer ${token}` })).rejects.toThrow(
    'ECONNREFUSED',
  );
});

test('dispose removes its own port file but not one written by another instance', async () => {
  const { directory } = await startServer();
  const portFile = join(directory, TestApiServer.portFilename);
  await writeFile(portFile, '1234\nother-token\n');
  await apiServer?.dispose();
  expect(await readFile(portFile, 'utf-8')).toBe('1234\nother-token\n');
});

test('dispose before init listens leaves no server nor port file behind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'api-server-'));
  dataDir = directory;
  const server = newApiServer(directory);
  apiServer = server;
  await server.dispose();

  await expect(stat(join(directory, TestApiServer.portFilename))).rejects.toThrow('ENOENT');
  // dispose waits for init to finish listening, then closes the server
  expect(server.httpServer).toBeUndefined();
  // a later dispose (unbind on shutdown) must not fail on the already closed server
  await expect(server.dispose()).resolves.toBeUndefined();
});

test('dispose while the port file is written leaves no server nor port file behind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'api-server-'));
  dataDir = directory;
  const server = newApiServer(directory);
  apiServer = server;
  let disposing: Promise<void> | undefined;
  vi.mocked(LegacyDirectories.prototype.getDataDirectory).mockImplementation(() => {
    disposing = server.dispose();
    return directory;
  });
  await server.settled;
  await disposing;

  await expect(stat(join(directory, TestApiServer.portFilename))).rejects.toThrow('ENOENT');
  expect(server.httpServer).toBeUndefined();
});

test('a port file that cannot be written stops the server', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'api-server-'));
  dataDir = directory;
  const server = newApiServer(join(directory, 'missing'));
  apiServer = server;

  await server.settled;

  expect(console.error).toHaveBeenCalledWith(
    'API server: failed to start',
    expect.objectContaining({ code: 'ENOENT' }),
  );
  expect(server.httpServer).toBeUndefined();
});

test('serves its OpenAPI document behind the token', async () => {
  const { port, token } = await startServer();

  const unauthorized = await call(port, 'GET', '/api/openapi.json', {});
  const response = await call(port, 'GET', '/api/openapi.json', { authorization: `Bearer ${token}` });

  expect(unauthorized.status).toBe(401);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toEqual(openApiSpec);
});

test.each(
  Object.entries(openApiSpec.paths).flatMap(([path, pathItem]) =>
    Object.entries(pathItem).map(([method, operation]) => ({
      method: method.toUpperCase(),
      path,
      schema: operation.responses['200'].content['application/json'].schema,
    })),
  ),
)('$method $path answers the 200 body declared in the spec', async ({ method, path, schema }) => {
  const { port, token } = await startServer();
  const validate = createValidator(schema);

  const response = await call(port, method, path.replace('{gateway}', 'gw1').replace('{name}', 'ws1'), {
    authorization: `Bearer ${token}`,
  });

  expect(response.status).toBe(200);
  expect(validate(JSON.parse(response.body)), JSON.stringify(validate.errors)).toBe(true);
});

test('answers a method the spec does not declare on a known path with a JSON 404', async () => {
  const { port, token } = await startServer();

  const res = await call(port, 'POST', '/api/gateways', { authorization: `Bearer ${token}` });

  expect(res.status).toBe(404);
  expect(JSON.parse(res.body)).toEqual({ error: 'Not found' });
});

test('the listed gateways and sandboxes match their OpenAPI schemas', async () => {
  const { port, token } = await startServer();
  vi.mocked(AgentWorkspaceManager.prototype.listOpenshellSandboxes).mockResolvedValue([
    {
      gateway: gateway1,
      sandboxes: [
        {
          id: 'id1',
          name: 'ws1',
          phase: 'Ready',
          resource_version: 3,
          labels: { key: 'value' },
          sourcePath: '/home/user/project',
        },
      ],
    },
  ]);
  const { Gateway, Sandbox } = openApiSpec.components.schemas;

  const gateways = await call(port, 'GET', '/api/gateways', { authorization: `Bearer ${token}` });
  const sandboxList = await call(port, 'GET', '/api/gateways/gw1/sandboxes', { authorization: `Bearer ${token}` });

  expect(gateways.status).toBe(200);
  expect(sandboxList.status).toBe(200);
  // every field the server sends is documented, and every required one is sent
  for (const [{ required, properties }, items] of [
    [Gateway, JSON.parse(gateways.body)],
    [Sandbox, JSON.parse(sandboxList.body)],
  ] as const) {
    expect(items).not.toHaveLength(0);
    for (const item of items) {
      expect(Object.keys(item)).toEqual(expect.arrayContaining(required));
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(item)));
    }
  }
});
