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

import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createWriteStream, type WriteStream } from 'node:fs';
import {
  access,
  type FileHandle,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type * as Timers from 'node:timers/promises';
import { setTimeout as delay } from 'node:timers/promises';

import type { CancellationToken, RunResult } from '@openkaiden/api';
import { parse as parseToml } from 'smol-toml';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';

import type { CliToolRegistry } from '/@/plugin/cli-tool-registry.js';
import type { Directories } from '/@/plugin/directories.js';
import type { OpenshellGatewayManager } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { OpenShellRegistry } from '/@/plugin/openshell-registry.js';
import type { Proxy as ProxyService } from '/@/plugin/proxy.js';
import type { NotificationRegistry } from '/@/plugin/tasks/notification-registry.js';
import { Exec } from '/@/plugin/util/exec.js';
import { getFreePort, isFreePort } from '/@/plugin/util/port.js';
import type { Properties } from '/@/plugin/util/properties.js';
import { isLinux, isMac, isWindows } from '/@/util.js';
import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { CliToolInfo } from '/@api/cli-tool-info.js';
import type { GatewayInfo, ListedGateway } from '/@api/openshell-gateway-info.js';

import { type DeleteGatewayResult, OpenshellGateway } from './openshell-gateway.js';

vi.mock(import('node:child_process'));
vi.mock(import('node:fs'));
vi.mock(import('node:fs/promises'));
vi.mock(import('node:timers/promises'));
vi.mock(import('/@/plugin/openshell-registry.js'));
vi.mock(import('/@/plugin/util/exec.js'));
vi.mock(import('/@/plugin/util/port.js'));
vi.mock(import('/@/util.js'));

const GATEWAY_BINARY = '/usr/local/bin/openshell-gateway';
const KAIDEN_DATA_DIRECTORY = '/home/user/.local/share/kaiden';
const KAIDEN_STATE_DIRECTORY = '/home/user/.local/state/kaiden';
const GATEWAY_STORAGE_DIRECTORY = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'kaiden-local');
const GATEWAY_CONFIG_PATH = join(GATEWAY_STORAGE_DIRECTORY, 'gateway.toml');
const GATEWAY_DB_URL = `sqlite:${join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db')}?mode=rwc`;
const GATEWAY_LOG_PATH = join(GATEWAY_STORAGE_DIRECTORY, 'gateway.log');
const BIND_MOUNT_DRIVER_SETTINGS =
  'enable_bind_mounts = true\nallow_driver_config = true\nresource_admission = { enabled = false }\n';

type MockWriteStream = WriteStream & {
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
};

const gatewayLogStream = Object.assign(new EventEmitter(), {
  write: vi.fn(),
  end: vi.fn(),
}) as unknown as MockWriteStream;

const closeLogFile = vi.fn();

function createMockChildProcess(): ChildProcess & { _stdout: EventEmitter; _stderr: EventEmitter } {
  const proc = new EventEmitter() as ChildProcess & { _stdout: EventEmitter; _stderr: EventEmitter };
  proc._stdout = new EventEmitter();
  proc._stderr = new EventEmitter();
  Object.defineProperty(proc, 'stdout', { get: (): EventEmitter => proc._stdout });
  Object.defineProperty(proc, 'stderr', { get: (): EventEmitter => proc._stderr });
  proc.kill = vi.fn().mockReturnValue(true);
  return proc;
}

function fileNotFound(): Error {
  return Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
}

function mockExecResult(stdout = ''): RunResult {
  return { command: GATEWAY_BINARY, stdout, stderr: '' };
}

function listed(name: string, endpoint: string, overrides: Partial<ListedGateway['metadata']> = {}): ListedGateway {
  return {
    metadata: { name, gateway_endpoint: endpoint, is_remote: false, gateway_port: 0, ...overrides },
    source: 'user',
  };
}

class TestOpenshellGateway extends OpenshellGateway {
  static readonly willStartTimeoutMs = OpenshellGateway.WILL_START_TIMEOUT_MS;
  readonly stoppedGatewayNames: string[] = [];

  override stopAndDrainGateway(name: string): Promise<void> {
    this.stoppedGatewayNames.push(name);
    return super.stopAndDrainGateway(name);
  }
}

class GatewayFixture {
  readonly process = createMockChildProcess();

  exitOnKill(): void {
    vi.mocked(this.process.kill).mockImplementation(() => {
      this.process.emit('exit', undefined, 'SIGTERM');
      return true;
    });
  }

  discoverNamedGateway(): void {
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:17675')]);
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('not ready'));
  }

  failSignals(proc: ChildProcess = this.process): void {
    vi.mocked(proc.kill).mockImplementation(() => {
      throw new Error('kill ENOSYS');
    });
  }
}

let exec: Exec;
let openShellRegistry: OpenShellRegistry;
let gateway: TestOpenshellGateway;
let logFile: FileHandle;
let fixture: GatewayFixture;

const cliToolRegistry = {
  getCliToolInfos: vi.fn(),
} as unknown as CliToolRegistry;

const gatewayManager = {
  listGateways: vi.fn(),
  getActiveGateway: vi.fn(),
  setActiveGateway: vi.fn(),
  health: vi.fn(),
  addGateway: vi.fn(),
  removeGateway: vi.fn(),
  deleteGateway: vi.fn(),
  getGateway: vi.fn(),
  getGatewayInfo: vi.fn(),
} as unknown as OpenshellGatewayManager;

const directories = {
  getDataDirectory: vi.fn().mockReturnValue(KAIDEN_DATA_DIRECTORY),
  getStateDirectory: vi.fn().mockReturnValue(KAIDEN_STATE_DIRECTORY),
} as unknown as Directories;

const notificationRegistry = {
  addNotification: vi.fn(),
} as unknown as NotificationRegistry;

beforeEach(() => {
  vi.resetAllMocks();
  exec = new Exec({} as unknown as ProxyService);
  vi.useRealTimers();
  vi.mocked(delay).mockImplementation(
    (ms, value, options) =>
      new Promise((resolve, reject) => {
        const signal = options?.signal;
        const abortError = new DOMException('The operation was aborted', 'AbortError');
        if (signal?.aborted) {
          reject(abortError);
          return;
        }
        const timeout = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        }, ms);
        const onAbort = (): void => {
          clearTimeout(timeout);
          reject(abortError);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
  );
  vi.mocked(getFreePort).mockResolvedValue(29670);
  gatewayLogStream.removeAllListeners();
  vi.mocked(directories.getDataDirectory).mockReturnValue(KAIDEN_DATA_DIRECTORY);
  vi.mocked(directories.getStateDirectory).mockReturnValue(KAIDEN_STATE_DIRECTORY);
  vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([
    { name: 'openshell-gateway', path: GATEWAY_BINARY },
  ] as unknown as CliToolInfo[]);
  vi.mocked(createWriteStream).mockReturnValue(gatewayLogStream);
  vi.mocked(access).mockRejectedValue(fileNotFound());
  logFile = { fd: 42, close: closeLogFile } as unknown as FileHandle;
  vi.mocked(open).mockResolvedValue(logFile);
  vi.mocked(writeFile).mockResolvedValue();
  vi.mocked(unlink).mockResolvedValue();
  vi.mocked(isFreePort).mockResolvedValue(true);
  vi.mocked(gatewayManager.removeGateway).mockResolvedValue();
  vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
  vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue(undefined);
  vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({ status: 'healthy', compute_drivers: [] });
  vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });
  vi.mocked(gatewayManager.addGateway).mockResolvedValue();
  vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
  vi.mocked(rename).mockResolvedValue(undefined);
  vi.mocked(readFile).mockResolvedValue('');
  openShellRegistry = new OpenShellRegistry({} as ApiSenderType, {} as Properties);
  gateway = new TestOpenshellGateway(
    cliToolRegistry,
    gatewayManager,
    directories,
    exec,
    notificationRegistry,
    openShellRegistry,
  );
  fixture = new GatewayFixture();
  vi.mocked(spawn).mockReturnValue(fixture.process);
  vi.mocked(exec.exec).mockResolvedValue(mockExecResult(''));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(['default', 'created'])('%s gateway process environment', launch => {
  test.each([
    { platformKind: 'darwin', path: '/usr/bin:/bin' },
    { platformKind: 'linux', path: '/usr/bin:/bin' },
    { platformKind: 'darwin', path: undefined },
    { platformKind: 'linux', path: undefined },
    { platformKind: 'darwin', path: '' },
    { platformKind: 'linux', path: '' },
    { platformKind: 'win32', path: 'C:\\Windows\\System32' },
  ])('prepares the child environment on $platformKind with PATH=$path', async ({ platformKind, path }) => {
    vi.mocked(isMac).mockReturnValue(platformKind === 'darwin');
    vi.mocked(isLinux).mockReturnValue(platformKind === 'linux');
    vi.stubEnv('PATH', path);
    vi.stubEnv('NO_COLOR', '0');
    vi.stubEnv('OPENSHELL_LOG_LEVEL', 'debug');
    const bundleDirectory = join('/bundled tools', 'openshell');
    vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([
      { name: 'openshell-gateway', path: join(bundleDirectory, 'openshell-gateway') },
    ] as unknown as CliToolInfo[]);
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.116'));

    if (launch === 'default') {
      await gateway.start();
    } else {
      await gateway.createLocalGateway({
        name: 'local-dev',
        bindAddress: '127.0.0.1',
        port: 17675,
        driver: 'vm',
      });
    }

    const env = vi.mocked(spawn).mock.calls[0]?.[2]?.env;
    const expectedPath =
      platformKind === 'win32' ? path : path ? `${bundleDirectory}${delimiter}${path}` : bundleDirectory;
    expect(env?.['PATH']).toBe(expectedPath);
    expect(env?.['NO_COLOR']).toBe('1');
    expect(env?.['OPENSHELL_LOG_LEVEL']).toBe('debug');
    expect(process.env['PATH']).toBe(path);
    expect(process.env['NO_COLOR']).toBe('0');
  });

  test.each([
    { platform: 'macOS and Linux', windows: false, defaultStateHome: join(KAIDEN_STATE_DIRECTORY, '67d3b7e3') },
    { platform: 'Windows', windows: true, defaultStateHome: join(GATEWAY_STORAGE_DIRECTORY, 'state') },
  ])('should set XDG_STATE_HOME to the gateway state folder on $platform', async ({ windows, defaultStateHome }) => {
    vi.mocked(isWindows).mockReturnValue(windows);
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.116'));

    if (launch === 'default') {
      await gateway.start();
      expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env?.['XDG_STATE_HOME']).toBe(defaultStateHome);
    } else {
      await gateway.createLocalGateway({
        name: 'local-dev',
        bindAddress: '127.0.0.1',
        port: 17675,
        driver: 'vm',
      });
      expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env?.['XDG_STATE_HOME']).toBe(
        windows
          ? join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev', 'state')
          : join(KAIDEN_STATE_DIRECTORY, '81cbc66b'),
      );
    }
  });
});

describe('gateway state folder', () => {
  const LOCAL_DEV_STATE_HOME = join(KAIDEN_STATE_DIRECTORY, '81cbc66b');

  async function createdStateHome(name: string): Promise<string> {
    await gateway.createLocalGateway({ name, bindAddress: '127.0.0.1', port: 17675, driver: 'podman' });
    const stateHome = vi.mocked(spawn).mock.calls[0]?.[2]?.env?.['XDG_STATE_HOME'];
    assert(stateHome);
    return stateHome;
  }

  beforeEach(() => {
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.1.11'));
  });

  test('gives instances with different data folders their own state folder', async () => {
    vi.mocked(directories.getDataDirectory).mockReturnValue('/home/user/kaiden-dev');

    const stateHome = await createdStateHome('local-dev');

    expect(dirname(stateHome)).toBe(dirname(LOCAL_DEV_STATE_HOME));
    expect(stateHome).not.toBe(LOCAL_DEV_STATE_HOME);
  });

  test('keeps the state folder length independent of a long gateway name', async () => {
    // OpenShell binds the driver socket at `$XDG_STATE_HOME/openshell/run/<driver>/<6 chars>/driver.sock`.
    const stateHome = await createdStateHome('customer-environment-podman-gateway-with-a-long-name');

    expect(dirname(stateHome)).toBe(dirname(LOCAL_DEV_STATE_HOME));
    expect(basename(stateHome)).toMatch(/^[0-9a-f]{8}$/);
  });

  test('keeps the default gateway in its storage folder when its config cannot be written', async () => {
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('permission denied'));

    await gateway.start();

    expect(vi.mocked(spawn).mock.calls[0]?.[2]?.env?.['XDG_STATE_HOME']).toBe(join(GATEWAY_STORAGE_DIRECTORY, 'state'));
  });

  describe('of a created gateway that is started again', () => {
    const LOCAL_DEV_STORAGE = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev');
    const LOCAL_DEV_CONFIG = join(LOCAL_DEV_STORAGE, 'gateway.toml');
    const UNPINNED_CONFIG = '[openshell]\nversion = 2\n';

    async function startedStateHome(config: Promise<string>): Promise<string | undefined> {
      vi.mocked(access).mockResolvedValue(undefined);
      vi.mocked(gatewayManager.getGateway).mockResolvedValue({
        name: 'local-dev',
        gateway_endpoint: 'http://127.0.0.1:17675',
        is_remote: false,
        gateway_port: 17675,
      });
      vi.mocked(readFile).mockImplementation(path => (path === LOCAL_DEV_CONFIG ? config : Promise.resolve('')));

      await gateway.startManagedGateway('local-dev');

      return vi.mocked(spawn).mock.calls[0]?.[2]?.env?.['XDG_STATE_HOME'];
    }

    test.each([
      {
        config: 'sets the key path',
        content: `${UNPINNED_CONFIG}\n[openshell.gateway.credential_storage]\nkey_encryption_key_path = '/key'\n`,
      },
      {
        config: 'sets the key variable',
        content: `${UNPINNED_CONFIG}\n[openshell.gateway.credential_storage]\nkey_encryption_key_env = 'KEY'\n`,
      },
      { config: 'gets the key pinned', content: UNPINNED_CONFIG },
    ])('uses the short state folder when its gateway.toml $config', async ({ content }) => {
      expect(await startedStateHome(Promise.resolve(content))).toBe(LOCAL_DEV_STATE_HOME);
    });

    test.each([
      {
        reason: 'has an empty credential storage table',
        config: (): Promise<string> => Promise.resolve(`${UNPINNED_CONFIG}\n[openshell.gateway.credential_storage]\n`),
      },
      { reason: 'cannot be read', config: (): Promise<string> => Promise.reject(new Error('EACCES')) },
      { reason: 'is not valid TOML', config: (): Promise<string> => Promise.resolve('[openshell') },
    ])('keeps its storage folder when its gateway.toml $reason', async ({ config }) => {
      expect(await startedStateHome(config())).toBe(join(LOCAL_DEV_STORAGE, 'state'));
    });

    test('keeps its storage folder when writing the pinned config fails', async () => {
      vi.mocked(writeFile).mockRejectedValue(new Error('ENOSPC'));

      expect(await startedStateHome(Promise.resolve(UNPINNED_CONFIG))).toBe(join(LOCAL_DEV_STORAGE, 'state'));
    });
  });
});

describe('credential store key path', () => {
  const LOCAL_DEV_STORAGE = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev');
  const LOCAL_DEV_CONFIG = join(LOCAL_DEV_STORAGE, 'gateway.toml');
  const CREDENTIAL_KEY_SEGMENTS = ['state', 'openshell', 'gateway', 'credentials', 'key-encryption-key.bin'];
  const PRE_PIN_CONFIG = '[openshell]\nversion = 2\n\n[openshell.gateway.auth]\nallow_unauthenticated_users = true\n';

  function writtenConfig(configPath: string): string {
    const content = vi.mocked(writeFile).mock.calls.find(([path]) => path === configPath)?.[1];
    assert(typeof content === 'string');
    return content;
  }

  // The pinned config is written to a uniquely named copy next to gateway.toml, then renamed over it.
  function isTemporaryConfig(path: unknown): path is string {
    return (
      typeof path === 'string' &&
      /^gateway\.toml\.[0-9a-f-]{36}\.tmp$/.test(basename(path)) &&
      dirname(path) === LOCAL_DEV_STORAGE
    );
  }

  function temporaryConfigWrites(): unknown[][] {
    return vi.mocked(writeFile).mock.calls.filter(([path]) => isTemporaryConfig(path));
  }

  function temporaryConfigWrite(): { path: string; content: unknown; options: unknown } {
    const writes = temporaryConfigWrites();
    expect(writes).toHaveLength(1);
    const [path, content, options] = writes[0] ?? [];
    assert(isTemporaryConfig(path));
    return { path, content, options };
  }

  function mockTemporaryConfigWrite(result: () => Promise<void>): void {
    vi.mocked(writeFile).mockImplementation(path => (isTemporaryConfig(path) ? result() : Promise.resolve()));
  }

  function expectStartedWithPinWarning(): void {
    expect(spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(console.warn)).toHaveBeenCalledWith(
      expect.stringContaining('unable to pin the credential store key path of "local-dev"'),
    );
  }

  // The PID file is read before gateway.toml, so only gateway.toml gets the given content.
  function mockLocalDevConfig(content: Promise<string>): void {
    vi.mocked(readFile).mockImplementation(path => (path === LOCAL_DEV_CONFIG ? content : Promise.resolve('')));
  }

  function mockCreatedLocalDev(): void {
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'local-dev',
      gateway_endpoint: 'http://127.0.0.1:17675',
      is_remote: false,
      gateway_port: 17675,
    });
  }

  beforeEach(() => {
    console.warn = vi.fn();
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.1.11'));
  });

  test.each(['vm', 'podman', 'docker'] as const)('pins the key of the default %s gateway', async driver => {
    await gateway.start({ driver });

    expect(parseToml(writtenConfig(GATEWAY_CONFIG_PATH))).toMatchObject({
      openshell: {
        gateway: {
          credential_storage: {
            key_encryption_key_path: resolve(GATEWAY_STORAGE_DIRECTORY, ...CREDENTIAL_KEY_SEGMENTS),
          },
        },
      },
    });
  });

  test('pins an absolute key path when the data folder is relative', async () => {
    // OpenShell rejects a relative key_encryption_key_path.
    vi.mocked(directories.getDataDirectory).mockReturnValue('kaiden');

    await gateway.start();

    const content = writtenConfig(join('kaiden', 'openshell-gateways', 'kaiden-local', 'gateway.toml'));
    const keyPath = /key_encryption_key_path = '''(.+)'''/.exec(content)?.[1];
    assert(keyPath);
    expect(isAbsolute(keyPath)).toBe(true);
    expect(keyPath).toBe(resolve('kaiden', 'openshell-gateways', 'kaiden-local', ...CREDENTIAL_KEY_SEGMENTS));
  });

  test.each(['vm', 'podman', 'docker'] as const)('pins the key of a new %s gateway', async driver => {
    await gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675, driver });

    expect(parseToml(writtenConfig(LOCAL_DEV_CONFIG))).toMatchObject({
      openshell: {
        gateway: {
          credential_storage: { key_encryption_key_path: resolve(LOCAL_DEV_STORAGE, ...CREDENTIAL_KEY_SEGMENTS) },
        },
      },
    });
  });

  test('pins the key of a gateway created by an earlier version before starting it', async () => {
    mockCreatedLocalDev();
    mockLocalDevConfig(Promise.resolve(PRE_PIN_CONFIG));

    await gateway.startManagedGateway('local-dev');

    const { path: temporaryPath, content, options } = temporaryConfigWrite();
    expect(options).toEqual({ encoding: 'utf-8', flag: 'wx' });
    assert(typeof content === 'string');
    expect(content.startsWith(PRE_PIN_CONFIG)).toBe(true);
    expect(parseToml(content)).toMatchObject({
      openshell: {
        gateway: {
          auth: { allow_unauthenticated_users: true },
          credential_storage: { key_encryption_key_path: resolve(LOCAL_DEV_STORAGE, ...CREDENTIAL_KEY_SEGMENTS) },
        },
      },
    });
    expect(rename).toHaveBeenCalledWith(temporaryPath, LOCAL_DEV_CONFIG);
    expect(rm).not.toHaveBeenCalledWith(temporaryPath, expect.anything());
    expect(vi.mocked(rename).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(spawn).mock.invocationCallOrder[0] ?? 0,
    );
  });

  test('leaves the config of a gateway whose credential storage is already set unchanged', async () => {
    mockCreatedLocalDev();
    mockLocalDevConfig(
      Promise.resolve(`${PRE_PIN_CONFIG}\n[openshell.gateway.credential_storage]\nkey_encryption_key_env = "KEK"\n`),
    );

    await gateway.startManagedGateway('local-dev');

    expect(temporaryConfigWrites()).toEqual([]);
    expect(rename).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
  });

  test.each([
    { reason: 'cannot be read', content: (): Promise<string> => Promise.reject(new Error('EACCES')) },
    { reason: 'is not valid TOML', content: (): Promise<string> => Promise.resolve('[openshell') },
    { reason: 'does not have the expected shape', content: (): Promise<string> => Promise.resolve('openshell = 1') },
    {
      reason: 'defines the gateway table inline',
      content: (): Promise<string> =>
        Promise.resolve('[openshell]\nversion = 2\ngateway = { auth = { allow_unauthenticated_users = true } }\n'),
    },
  ])('still starts a created gateway whose config $reason', async ({ content }) => {
    mockCreatedLocalDev();
    mockLocalDevConfig(content());

    await gateway.startManagedGateway('local-dev');

    expect(temporaryConfigWrites()).toEqual([]);
    expect(rename).not.toHaveBeenCalled();
    expectStartedWithPinWarning();
  });

  test('keeps the config and still starts a created gateway when writing the pinned config fails', async () => {
    mockCreatedLocalDev();
    mockLocalDevConfig(Promise.resolve(PRE_PIN_CONFIG));
    mockTemporaryConfigWrite(() => Promise.reject(new Error('ENOSPC')));

    await gateway.startManagedGateway('local-dev');

    const { path: temporaryPath } = temporaryConfigWrite();
    expect(rename).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledWith(temporaryPath, { force: true });
    expectStartedWithPinWarning();
  });

  test.each([
    { cleanup: 'succeeds', rmResult: (): Promise<void> => Promise.resolve() },
    { cleanup: 'fails', rmResult: (): Promise<void> => Promise.reject(new Error('EBUSY')) },
  ])('removes its copy and still starts a created gateway when replacing the config fails and cleanup $cleanup', async ({
    rmResult,
  }) => {
    mockCreatedLocalDev();
    mockLocalDevConfig(Promise.resolve(PRE_PIN_CONFIG));
    vi.mocked(rename).mockRejectedValue(new Error('EPERM'));
    vi.mocked(rm).mockImplementation(rmResult);

    await gateway.startManagedGateway('local-dev');

    const { path: temporaryPath } = temporaryConfigWrite();
    expect(rm).toHaveBeenCalledWith(temporaryPath, { force: true });
    expectStartedWithPinWarning();
  });

  test('leaves an existing file with the copy name alone and still starts a created gateway', async () => {
    mockCreatedLocalDev();
    mockLocalDevConfig(Promise.resolve(PRE_PIN_CONFIG));
    mockTemporaryConfigWrite(() => Promise.reject(Object.assign(new Error('EEXIST'), { code: 'EEXIST' })));

    await gateway.startManagedGateway('local-dev');

    expect(rename).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
    expectStartedWithPinWarning();
  });
});

describe('init', () => {
  test('does not inspect storage paths for invalid registered gateway names', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('../outside', 'http://127.0.0.1:17675')]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('../outside');
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(access).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  test.each([
    '127.0.0.1',
    'localhost',
    '0.0.0.0',
  ])('starts a stopped gateway using its registered bind address %s', async bindAddress => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', `http://${bindAddress}:17675`)]);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining([
        '--config',
        join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev', 'gateway.toml'),
        '--port',
        '17675',
        '--bind-address',
        bindAddress,
      ]),
      expect.objectContaining({ detached: false }),
    );
  });

  test('skips auto-start when existing gateway is healthy and already active', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-gw', 'https://127.0.0.1:8443')]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('local-gw');
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(gatewayManager.listGateways).toHaveBeenCalled();
    expect(gatewayManager.health).toHaveBeenCalledWith('local-gw');
    expect(spawn).not.toHaveBeenCalled();
    expect(createWriteStream).not.toHaveBeenCalled();
    expect(gatewayManager.setActiveGateway).not.toHaveBeenCalled();
  });

  test('selects healthy gateway when it is not active', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('kaiden-alt', 'http://127.0.0.1:18080')]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(gatewayManager.setActiveGateway).toHaveBeenCalledWith('kaiden-alt');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('auto-starts kaiden-local on 29670 without deduplicating a stopped standalone gateway on 17670', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('openshell', 'http://127.0.0.1:17670')]);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(getFreePort).mockImplementation(async (port = 0) => port);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('standalone gateway stopped'))
      .mockRejectedValueOnce(new Error('no gateway on the default port'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(spawn).toHaveBeenCalledWith(GATEWAY_BINARY, expect.arrayContaining(['--port', '29670']), expect.anything());
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:29670', gateway_port: 29670 }),
    );
    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('openshell');
    expect(gateway.isRunning()).toBe(true);
  });

  test('prefers external gateway over kaiden-local on same port and removes kaiden-local', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed('kaiden-local', 'http://127.0.0.1:17670'),
      listed('openshell', 'http://127.0.0.1:17670'),
    ]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('kaiden-local');
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(gatewayManager.setActiveGateway).toHaveBeenCalledWith('openshell');
    expect(gatewayManager.removeGateway).toHaveBeenCalledWith('kaiden-local');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('removes stale gateway when kaiden-local is healthy on same port', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed('my-private-gw', 'http://localhost:17670'),
      listed('kaiden-local', 'http://127.0.0.1:17670'),
    ]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('kaiden-local');
    // my-private-gw (ordered first due to same-port priority) is unreachable,
    // kaiden-local is healthy
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(gatewayManager.removeGateway).toHaveBeenCalledWith('my-private-gw');
    expect(gatewayManager.setActiveGateway).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  test('removes stale gateway on same port after auto-starting kaiden-local', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    vi.mocked(gatewayManager.listGateways)
      // init() discovery: only the stale external gateway
      .mockResolvedValueOnce([listed('my-private-gw', 'http://127.0.0.1:29670')])
      // removeSamePortGateways(): both exist after registration
      .mockResolvedValueOnce([
        listed('my-private-gw', 'http://127.0.0.1:29670'),
        listed('kaiden-local', 'http://127.0.0.1:29670'),
      ]);

    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('connection refused')) // stale gateway unreachable
      .mockRejectedValueOnce(new Error('connection refused')) // orphan check on default port
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' }); // waitForReady
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.init();

    expect(spawn).toHaveBeenCalled();
    expect(gatewayManager.removeGateway).toHaveBeenCalledWith('my-private-gw');
  });

  test('replaces stopped legacy kaiden-local on 17670 with a gateway on 29670', async () => {
    const legacyGateway = listed('kaiden-local', 'http://127.0.0.1:17670', { gateway_port: 17670 });
    vi.mocked(gatewayManager.listGateways).mockResolvedValueOnce([legacyGateway]);
    vi.mocked(gatewayManager.getGateway).mockResolvedValueOnce(legacyGateway.metadata);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('legacy gateway stopped'))
      .mockRejectedValueOnce(new Error('no gateway on the new default port'));

    await gateway.init();

    expect(gatewayManager.removeGateway).toHaveBeenNthCalledWith(1, 'kaiden-local');
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith('kaiden-local', {
      name: 'kaiden-local',
      gateway_endpoint: 'http://127.0.0.1:29670',
      is_remote: false,
      gateway_port: 29670,
    });
    expect(getFreePort).toHaveBeenCalledWith(29670);
    expect(spawn).toHaveBeenCalledWith(GATEWAY_BINARY, expect.arrayContaining(['--port', '29670']), expect.anything());
    expect(gateway.isRunning()).toBe(true);
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });

  test('auto-starts local gateway when no gateways exist and port is free', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    // The orphan check fails (health rejects), then auto-start health check succeeds
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.init();

    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.stringContaining('compute_driver = "podman"'),
      'utf-8',
    );
    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--port', '29670']),
      expect.objectContaining({ detached: false }),
    );
  });

  test('reuses orphan gateway when port is already healthy', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(spawn).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).toHaveBeenCalledWith(
      'kaiden-local',
      expect.objectContaining({
        name: 'kaiden-local',
        gateway_endpoint: 'http://127.0.0.1:29670',
        is_remote: false,
      }),
    );
  });

  test('skips auto-start when discovery fails and binary is not registered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockRejectedValue(new Error('config dir not found'));
    vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([] as unknown as CliToolInfo[]);

    await gateway.init();

    expect(spawn).not.toHaveBeenCalled();
  });

  test('does not auto-start local gateway on Windows when no gateways exist', async () => {
    vi.mocked(isWindows).mockReturnValue(true);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('connection refused'));
    const startListener = vi.fn();
    const failedListener = vi.fn();
    gateway.onDidGatewayStart(startListener);
    gateway.onDidGatewayInitFailed(failedListener);

    await gateway.init();

    expect(spawn).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(startListener).not.toHaveBeenCalled();
    expect(failedListener).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });

  test(`don't reuses orphan gateway on default port on Windows`, async () => {
    vi.mocked(isWindows).mockReturnValue(true);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    const startListener = vi.fn();
    gateway.onDidGatewayStart(startListener);

    await gateway.init();

    expect(spawn).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
    expect(gatewayManager.health).not.toHaveBeenCalled();
    expect(startListener).not.toHaveBeenCalled();
  });
});

describe('init port allocation', () => {
  test.each([29670, 29671, 29672, 65535])('starts and registers kaiden-local on available port %s', async port => {
    vi.mocked(getFreePort).mockResolvedValue(port);
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('default port is not a healthy gateway'));

    await gateway.init();

    expect(getFreePort).toHaveBeenCalledWith(29670);
    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--port', String(port)]),
      expect.anything(),
    );
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: `http://127.0.0.1:${port}`, gateway_port: port }),
    );
    expect(gateway.isRunning()).toBe(true);
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });

  test.each([
    { host: '127.0.0.1', isRemote: false },
    { host: 'localhost', isRemote: true },
    { host: '[::1]', isRemote: true },
  ])('preserves a stopped local registration on fallback port $host:29671', async ({ host, isRemote }) => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed('local-dev', `http://${host}:29671`, { is_remote: isRemote }),
    ]);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('registered gateway stopped'))
      .mockRejectedValueOnce(new Error('default port is not a healthy gateway'));
    vi.mocked(getFreePort).mockResolvedValueOnce(29671).mockResolvedValue(29672);

    await gateway.init();

    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('local-dev');
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:29672', gateway_port: 29672 }),
    );
    expect(spawn).toHaveBeenCalledWith(GATEWAY_BINARY, expect.arrayContaining(['--port', '29672']), expect.anything());
    expect(gateway.isRunning()).toBe(true);
  });

  test('keeps consecutive port reservations when active gateway lookup fails', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed('local-one', 'http://127.0.0.1:29671'),
      listed('local-two', 'http://127.0.0.1:29672'),
    ]);
    vi.mocked(gatewayManager.getActiveGateway).mockRejectedValue(new Error('cannot read active gateway'));
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('default port is not a healthy gateway'));
    vi.mocked(getFreePort).mockResolvedValueOnce(29671).mockResolvedValueOnce(29672).mockResolvedValue(29673);

    await gateway.init();

    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('local-one');
    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('local-two');
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:29673', gateway_port: 29673 }),
    );
    expect(gateway.isRunning()).toBe(true);
  });

  test('reserves the fallback port of a created gateway whose restart fails', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:29671')]);
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('failed to spawn created gateway');
    });
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('created gateway stopped'))
      .mockRejectedValueOnce(new Error('created gateway restart failed'))
      .mockRejectedValueOnce(new Error('default port is not a healthy gateway'));
    vi.mocked(getFreePort).mockResolvedValueOnce(29671).mockResolvedValue(29672);

    await gateway.init();

    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('local-dev');
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:29672', gateway_port: 29672 }),
    );
    expect(gateway.canStopGateway('local-dev')).toBe(false);
    expect(gateway.isRunning()).toBe(true);
  });

  test.each([
    listed('kaiden-local', 'http://127.0.0.1:29671'),
    listed('remote-dev', 'https://gateway.example.com:29671', { is_remote: true }),
  ])('does not reserve the fallback port of $metadata.name', async registration => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([registration]);
    if (registration.metadata.name === 'kaiden-local') {
      vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('registered gateway stopped'));
    }
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('default port is not a healthy gateway'));
    vi.mocked(getFreePort).mockResolvedValue(29671);

    await gateway.init();

    expect(getFreePort).toHaveBeenCalledOnce();
    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('remote-dev');
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:29671', gateway_port: 29671 }),
    );
    expect(gateway.isRunning()).toBe(true);
  });

  test('continues auto-start when registration discovery fails', async () => {
    vi.mocked(gatewayManager.listGateways).mockRejectedValueOnce(new Error('cannot read registrations'));
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('default port is not a healthy gateway'));
    vi.mocked(getFreePort).mockResolvedValue(29671);

    await gateway.init();

    expect(gatewayManager.listGateways).toHaveBeenCalledOnce();
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:29671', gateway_port: 29671 }),
    );
    expect(gateway.isRunning()).toBe(true);
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });

  test('reports exhaustion when the last available port is reserved without requesting port 65536', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:65535')]);
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('connection refused'));
    vi.mocked(getFreePort).mockResolvedValue(65535);
    const failListener = vi.fn();
    gateway.onDidGatewayInitFailed(failListener);

    await gateway.init();

    const message = 'Unable to find an available gateway port: remaining ports are busy or reserved.';
    expect(getFreePort).toHaveBeenCalledExactlyOnceWith(29670);
    expect(gatewayManager.removeGateway).not.toHaveBeenCalledWith('local-dev');
    expect(spawn).not.toHaveBeenCalled();
    expect(gateway.isRunning()).toBe(false);
    expect(failListener).toHaveBeenCalledWith(message);
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: message, type: 'error' }),
    );
  });

  test('reports socket allocation failure without spawning a gateway', async () => {
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('default port is not a healthy gateway'));
    const message = 'Unable to find a free port: all ports in the valid range (1024-65535) are busy.';
    vi.mocked(getFreePort).mockRejectedValue(new Error(message));

    await gateway.init();

    expect(spawn).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: message, type: 'error' }),
    );
  });

  test('keeps kaiden-local registered without auto-starting while the previous gateway process is alive', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const previousGateway = listed('kaiden-local', 'http://127.0.0.1:29670', { gateway_port: 29670 });
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([previousGateway]);
    vi.mocked(gatewayManager.getGateway).mockResolvedValue(previousGateway.metadata);
    // Signal 0 checks this test process without sending it a signal or mocking the global process.
    vi.mocked(readFile).mockResolvedValue(String(process.pid));
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('previous gateway is shutting down'));
    const failListener = vi.fn();
    gateway.onDidGatewayInitFailed(failListener);

    await gateway.init();

    expect(readFile).toHaveBeenCalledOnce();
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
    expect(getFreePort).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    // The gateway banner reports the conflict, so no notification is added on top of it.
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
    expect(failListener).toHaveBeenCalledExactlyOnceWith(
      `A process recorded for kaiden-local is still alive (PID ${process.pid}).`,
    );
  });

  test('logs a failed removal of the stale kaiden-local registration and still auto-starts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const removeError = new Error('registry is read-only');
    vi.mocked(gatewayManager.removeGateway).mockRejectedValue(removeError);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('default port is not a healthy gateway'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.init();

    expect(gatewayManager.removeGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
    expect(warn).toHaveBeenCalledWith(
      '[openshell-gateway] failed to remove the stale kaiden-local registration:',
      removeError,
    );
    expect(spawn).toHaveBeenCalledWith(GATEWAY_BINARY, expect.arrayContaining(['--port', '29670']), expect.anything());
  });

  test('blocks auto-start when the recorded PID cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(new Error('EACCES: permission denied'));
    vi.mocked(gatewayManager.health).mockRejectedValueOnce(new Error('default port is not a healthy gateway'));

    await gateway.init();

    const message = 'Failed to read the PID file of gateway "kaiden-local": EACCES: permission denied';
    expect(readFile).toHaveBeenCalledOnce();
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(getFreePort).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({ body: message, type: 'error' }),
    );
  });
});

describe('createLocalGateway', () => {
  test('does not track an invalid name for disposal', async () => {
    await expect(
      gateway.createLocalGateway({ name: ' invalid/name ', bindAddress: '127.0.0.1', port: 17675 }),
    ).rejects.toThrow('Gateway name must start with a lowercase letter or number');

    await gateway.asyncDispose();

    expect(gateway.stoppedGatewayNames).not.toContain('invalid/name');
    expect(gatewayManager.listGateways).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  test('uses the trimmed name for creation and lifecycle tracking', async () => {
    await gateway.createLocalGateway({ name: ' local-dev ', bindAddress: '127.0.0.1', port: 17675 });

    expect(gatewayManager.addGateway).toHaveBeenCalledWith('local-dev', expect.objectContaining({ name: 'local-dev' }));
    expect(gateway.canStopGateway('local-dev')).toBe(true);

    fixture.exitOnKill();
    await gateway.stopAndDrainGateway('local-dev');
    expect(gateway.canStopGateway('local-dev')).toBe(false);
  });

  test.each([
    { owner: 'stopped-gw', endpoint: 'http://127.0.0.1:17675', isRemote: false },
    { owner: 'kaiden-local', endpoint: 'http://127.0.0.1:17675', isRemote: false },
    { owner: 'external-gw', endpoint: 'http://localhost:17675', isRemote: false },
    { owner: 'lan-gw', endpoint: 'http://192.168.1.10:17675', isRemote: false },
    { owner: 'remote-flagged-gw', endpoint: 'http://127.0.0.1:17675', isRemote: true },
  ])('rejects a port assigned to registered local gateway $owner', async ({ owner, endpoint, isRemote }) => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed(owner, endpoint, { is_remote: isRemote })]);

    await expect(
      gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 }),
    ).rejects.toThrow(`Port 17675 is already assigned to gateway "${owner}"`);

    expect(isFreePort).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
  });

  test('allows a port number used by a remote gateway', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed('remote-gw', 'https://gateway.example.com:17675', { is_remote: true }),
    ]);

    await gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 });

    expect(gatewayManager.addGateway).toHaveBeenCalledWith(
      'local-dev',
      expect.objectContaining({ gateway_endpoint: 'http://127.0.0.1:17675' }),
    );
  });

  test('preserves each requested endpoint when same-name creations overlap', async () => {
    const opening = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const openLogFile = vi.mocked(open).getMockImplementation();
    assert(openLogFile);
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const logFile = await openLogFile(...args);
      opening.resolve();
      await resume.promise;
      return logFile;
    });
    vi.mocked(spawn).mockImplementation(() => createMockChildProcess());

    const firstCreation = gateway.createLocalGateway({
      name: 'local-dev',
      bindAddress: '127.0.0.1',
      port: 17675,
    });
    await opening.promise;
    try {
      await gateway.createLocalGateway({
        name: 'local-dev',
        bindAddress: '127.0.0.1',
        port: 17676,
      });
    } finally {
      resume.resolve();
      await firstCreation;
    }

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(gatewayManager.addGateway).toHaveBeenCalledTimes(2);
    for (const [index, port] of [17676, 17675].entries()) {
      expect(spawn).toHaveBeenNthCalledWith(
        index + 1,
        GATEWAY_BINARY,
        expect.arrayContaining(['--port', String(port), '--bind-address', '127.0.0.1']),
        expect.anything(),
      );
      expect(gatewayManager.addGateway).toHaveBeenNthCalledWith(index + 1, 'local-dev', {
        name: 'local-dev',
        gateway_endpoint: `http://127.0.0.1:${port}`,
        is_remote: false,
        gateway_port: port,
      });
    }
  });

  describe('startup lifecycle', () => {
    const options = { name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 };

    beforeEach(() => {
      fixture.exitOnKill();
    });

    test('cancels every overlapping creation before spawning', async () => {
      const opening = Promise.withResolvers<FileHandle>();
      vi.mocked(open).mockReturnValue(opening.promise);
      const first = expect(gateway.createLocalGateway(options)).rejects.toThrow('startup cancelled by Stop');
      const second = expect(gateway.createLocalGateway({ ...options, port: 17676 })).rejects.toThrow(
        'startup cancelled by Stop',
      );
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));

      const stopping = gateway.stopAndDrainGateway(options.name);
      opening.resolve(logFile);
      await Promise.all([first, second, stopping]);

      expect(spawn).not.toHaveBeenCalled();
      expect(gateway.canStopGateway(options.name)).toBe(false);
      expect(closeLogFile).toHaveBeenCalledTimes(2);
    });

    test('cancels creation during registration and permits an immediate restart', async () => {
      const pending = Promise.withResolvers<void>();
      vi.mocked(gatewayManager.addGateway).mockReturnValueOnce(pending.promise);
      const events: string[] = [];
      const started = gateway.onDidGatewayStart(() => events.push('started'));
      try {
        const rejected = expect(gateway.createLocalGateway(options)).rejects.toThrow('startup cancelled by Stop');
        await vi.waitFor(() => expect(gatewayManager.addGateway).toHaveBeenCalled());
        const stopping = gateway.stopAndDrainGateway(options.name);
        pending.resolve();
        await stopping;
        expect(events).toEqual([]);
        expect(gateway.canStopGateway(options.name)).toBe(false);
        expect(spawn).toHaveBeenCalledOnce();
        expect(gatewayManager.removeGateway).toHaveBeenCalledOnce();
        expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
        expect(closeLogFile).toHaveBeenCalledOnce();
        vi.mocked(spawn).mockReturnValue(createMockChildProcess());
        await gateway.createLocalGateway(options);
        await rejected;
        expect(events).toEqual(['started']);
        expect(gateway.canStopGateway(options.name)).toBe(true);
      } finally {
        started.dispose();
      }
    });

    test('rejects readiness for a signal-terminated process without polling', async () => {
      Object.defineProperty(fixture.process, 'signalCode', { value: 'SIGTERM', configurable: true });
      vi.mocked(fixture.process.kill).mockImplementation(() => {
        queueMicrotask(() => fixture.process.emit('exit', undefined, 'SIGTERM'));
        return true;
      });
      await expect(gateway.createLocalGateway(options)).rejects.toThrow('Gateway process exited before becoming ready');
      expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
    });

    test('preserves readiness failure and removes the registration after an exit timeout', async () => {
      vi.useFakeTimers();
      vi.mocked(fixture.process.kill).mockReturnValue(true);
      vi.mocked(gatewayManager.getGatewayInfo).mockRejectedValue(new Error('not ready'));
      const starting = gateway.createLocalGateway(options);
      const rejected = expect(starting).rejects.toThrow('Gateway did not become ready');
      await vi.runAllTimersAsync();
      await rejected;

      expect(gatewayManager.removeGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
      expect(gateway.canStopGateway('local-dev')).toBe(true);
      expect(spawn).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);

      fixture.exitOnKill();
      await gateway.stopAndDrainGateway('local-dev');
      expect(gateway.canStopGateway('local-dev')).toBe(false);
    });
  });

  test.each([
    { platformKind: 'darwin', driver: 'vm' },
    { platformKind: 'linux', driver: 'vm' },
    { platformKind: 'win32', driver: 'podman' },
  ])('defaults a named gateway to the $driver driver on $platformKind', async ({ platformKind, driver }) => {
    vi.mocked(isMac).mockReturnValue(platformKind === 'darwin');
    vi.mocked(isLinux).mockReturnValue(platformKind === 'linux');
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.1.5'));

    await gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 });

    const configPath = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev', 'gateway.toml');
    const writtenContent = vi.mocked(writeFile).mock.calls.find(([path]) => path === configPath)?.[1];
    assert(typeof writtenContent === 'string');
    expect(parseToml(writtenContent)).toMatchObject({ openshell: { gateway: { compute_driver: driver } } });
  });

  test('sets a short VM driver state_dir for a named VM gateway', async () => {
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.116'));

    await gateway.createLocalGateway({
      name: 'local-dev',
      bindAddress: '127.0.0.1',
      port: 17675,
      driver: 'vm',
    });

    const configPath = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev', 'gateway.toml');
    const writtenContent = vi.mocked(writeFile).mock.calls.find(([path]) => path === configPath)?.[1];
    assert(typeof writtenContent === 'string');
    expect(parseToml(writtenContent)).toMatchObject({
      openshell: { drivers: { vm: { state_dir: join(KAIDEN_DATA_DIRECTORY, 'state', 'local-de-08846e81') } } },
    });
  });

  // process.geteuid() and process.getegid() don't exist on Windows, so they can't be stubbed there.
  test.skipIf(process.platform === 'win32')(
    'runs named VM gateway sandboxes as the gateway user on Linux',
    async () => {
      vi.mocked(isLinux).mockReturnValue(true);
      vi.spyOn(process, 'geteuid').mockReturnValue(1234);
      vi.spyOn(process, 'getegid').mockReturnValue(1235);
      vi.mocked(spawn).mockReturnValue(createMockChildProcess());
      vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.1.5'));

      await gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675, driver: 'vm' });

      const configPath = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev', 'gateway.toml');
      const writtenContent = vi.mocked(writeFile).mock.calls.find(([path]) => path === configPath)?.[1];
      assert(typeof writtenContent === 'string');
      expect(parseToml(writtenContent)).toMatchObject({
        openshell: { drivers: { vm: { sandbox_uid: 1234, sandbox_gid: 1235 } } },
      });
    },
  );

  test('keeps distinct bounded VM driver state_dirs for long gateway names with a shared prefix', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.116'));

    for (const name of ['customer-project-development-gateway', 'customer-project-staging-gateway']) {
      vi.mocked(spawn).mockReturnValue(createMockChildProcess());
      await gateway.createLocalGateway({ name, bindAddress: '127.0.0.1', port: 17675, driver: 'vm' });
    }

    const stateDirs = vi
      .mocked(writeFile)
      .mock.calls.filter(([path]) => String(path).endsWith('gateway.toml'))
      .map(([, content]) => (typeof content === 'string' ? parseToml(content) : undefined));
    expect(stateDirs).toEqual([
      expect.objectContaining({
        openshell: expect.objectContaining({
          drivers: {
            vm: expect.objectContaining({ state_dir: join(KAIDEN_DATA_DIRECTORY, 'state', 'customer-36c32574') }),
          },
        }),
      }),
      expect.objectContaining({
        openshell: expect.objectContaining({
          drivers: {
            vm: expect.objectContaining({ state_dir: join(KAIDEN_DATA_DIRECTORY, 'state', 'customer-a0c7b50c') }),
          },
        }),
      }),
    ]);
  });

  test('starts and registers a named plaintext gateway on loopback', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.createLocalGateway({
      name: 'local-dev',
      bindAddress: '127.0.0.1',
      port: 17675,
      driver: 'podman',
    });

    const storageDirectory = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev');
    expect(writeFile).toHaveBeenCalledWith(
      join(storageDirectory, 'gateway.toml'),
      expect.stringContaining('enable_bind_mounts = true'),
      'utf-8',
    );
    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining([
        '--port',
        '17675',
        '--bind-address',
        '127.0.0.1',
        '--config',
        join(storageDirectory, 'gateway.toml'),
        '--db-url',
        `sqlite:${join(storageDirectory, 'gateway.db')}?mode=rwc`,
        '--disable-tls',
      ]),
      expect.objectContaining({
        detached: false,
        stdio: ['ignore', 42, 42],
      }),
    );
    expect(gatewayManager.addGateway).toHaveBeenCalledWith(
      'local-dev',
      expect.objectContaining({
        name: 'local-dev',
        gateway_endpoint: 'http://127.0.0.1:17675',
        is_remote: false,
        gateway_port: 17675,
      }),
    );
  });

  test('cleans up the process and registration when startup fails', async () => {
    const proc = createMockChildProcess();
    Object.defineProperty(proc, 'exitCode', { get: () => 1 });
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await expect(
      gateway.createLocalGateway({
        name: 'local-dev',
        bindAddress: '127.0.0.1',
        port: 17675,
        driver: 'podman',
      }),
    ).rejects.toThrow('Gateway process exited before becoming ready');

    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(gatewayManager.removeGateway).toHaveBeenCalledWith('local-dev');
  });
});

describe('getGatewayBinaryPath', () => {
  test('returns path from CLI tool registry', () => {
    expect(gateway.getGatewayBinaryPath()).toBe(GATEWAY_BINARY);
  });

  test('returns undefined when openshell-gateway is not registered', () => {
    vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([] as unknown as CliToolInfo[]);
    expect(gateway.getGatewayBinaryPath()).toBeUndefined();
  });
});

describe('start', () => {
  test('concurrent callers await the same startup until it fails', async () => {
    const health = Promise.withResolvers<{ status: string; version: string }>();
    vi.mocked(gatewayManager.health).mockReturnValue(health.promise);
    vi.mocked(fixture.process.kill).mockImplementation(() => {
      Object.defineProperty(fixture.process, 'signalCode', { value: 'SIGTERM', configurable: true });
      fixture.process.emit('exit', undefined, 'SIGTERM');
      return true;
    });
    const first = gateway.start();
    await vi.waitFor(() => expect(gatewayManager.health).toHaveBeenCalledOnce());
    const second = gateway.start();
    const completion = Promise.allSettled([first, second]);
    const stopping = gateway.stop();
    health.resolve({ status: 'healthy', version: '1.0.0' });
    await stopping;
    const results = await completion;
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(spawn).toHaveBeenCalledOnce();
  });

  test('spawns the gateway process and writes its output only to the log', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();
    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      [
        '--config',
        GATEWAY_CONFIG_PATH,
        '--port',
        '29670',
        '--bind-address',
        '127.0.0.1',
        '--disable-tls',
        '--db-url',
        GATEWAY_DB_URL,
      ],
      expect.objectContaining({ detached: false }),
    );
    expect(createWriteStream).toHaveBeenCalledWith(GATEWAY_LOG_PATH, { flags: 'w' });
    expect(gatewayLogStream.write).not.toHaveBeenCalled();

    consoleLog.mockClear();
    consoleError.mockClear();
    const stdout = Buffer.from('routine gateway output\n');
    const stderr = Buffer.from('routine gateway diagnostic\n');
    proc._stdout.emit('data', stdout);
    proc._stderr.emit('data', stderr);

    expect(gatewayLogStream.write).toHaveBeenNthCalledWith(1, stdout);
    expect(gatewayLogStream.write).toHaveBeenNthCalledWith(2, stderr);
    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  test('registers gateway via gatewayManager before waiting for health', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(gatewayManager.addGateway).toHaveBeenCalledWith(
      'kaiden-local',
      expect.objectContaining({
        name: 'kaiden-local',
        gateway_endpoint: 'http://127.0.0.1:29670',
        is_remote: false,
      }),
    );
  });

  test('skips registerGateway when skipRegistration is true', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start({ skipRegistration: true });

    expect(spawn).toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
  });

  test('skips if already running', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();
    await gateway.start();

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('throws when gateway binary is not registered', async () => {
    vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([] as unknown as CliToolInfo[]);

    await expect(gateway.start()).rejects.toThrow('openshell-gateway binary not registered');
  });

  test('performs health check via gatewayManager', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(gatewayManager.health).toHaveBeenCalledWith('kaiden-local');
  });
});

describe('stop', () => {
  describe('managed shutdown', () => {
    beforeEach(async () => {
      vi.useFakeTimers();
      await gateway.start();
    });

    test('stopping one managed gateway leaves another running', async () => {
      const other = createMockChildProcess();
      vi.mocked(spawn).mockReturnValueOnce(other);
      await gateway.createLocalGateway({ name: 'other', bindAddress: '127.0.0.1', port: 17675 });
      const stopping = gateway.stopAndDrainGateway('other');
      other.emit('exit', 0, undefined);
      await stopping;
      expect(other.kill).toHaveBeenCalledWith('SIGTERM');
      expect(fixture.process.kill).not.toHaveBeenCalled();
      expect(gateway.isRunning()).toBe(true);
    });

    test('gives the managed gateway 60 seconds to shut down gracefully before sending SIGKILL', async () => {
      const stopping = gateway.stopAndDrainGateway('kaiden-local');
      await vi.advanceTimersByTimeAsync(59_999);
      expect(fixture.process.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.process.kill).toHaveBeenCalledTimes(2);
      expect(fixture.process.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
      fixture.process.emit('exit', undefined, 'SIGKILL');
      await stopping;
      expect(gateway.isRunning()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('falls back to SIGKILL when the managed gateway does not exit', async () => {
      const stopping = gateway.stopAndDrainGateway('kaiden-local');
      let completed = false;
      const completion = (async (): Promise<void> => {
        await stopping;
        completed = true;
      })();
      await vi.advanceTimersToNextTimerAsync();
      expect(completed).toBe(false);
      expect(gateway.isRunning()).toBe(true);
      expect(fixture.process.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
      expect(fixture.process.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
      fixture.process.emit('exit', undefined, 'SIGKILL');
      await completion;
      expect(gateway.isRunning()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    test.each([
      { failOn: 'SIGTERM', message: 'kill ENOSYS' },
      { failOn: undefined, message: 'did not exit after SIGKILL' },
    ])('retains ownership after $message', async ({ failOn, message }) => {
      Object.defineProperty(fixture.process, 'pid', { value: 12345 });
      vi.mocked(fixture.process.kill).mockImplementation(signal => {
        if (signal === failOn) {
          throw new Error('kill ENOSYS');
        }
        return true;
      });
      const listeners = fixture.process.listenerCount('exit');
      const errorListeners = fixture.process.listenerCount('error');
      const rejected = expect(gateway.stopAndDrainGateway('kaiden-local')).rejects.toThrow(message);
      await vi.runAllTimersAsync();
      await rejected;
      expect(gateway.isRunning()).toBe(true);
      expect(fixture.process.listenerCount('exit')).toBe(listeners);
      expect(fixture.process.listenerCount('error')).toBe(errorListeners);
      expect(vi.getTimerCount()).toBe(0);
      fixture.exitOnKill();
      await gateway.stop();
      expect(gateway.isRunning()).toBe(false);
    });
  });

  test('concurrent stops share one shutdown', async () => {
    vi.useFakeTimers();
    await gateway.start();
    const stopping = gateway.stop();
    const concurrent = gateway.stop();
    fixture.process.emit('exit', 0);
    await Promise.all([stopping, concurrent]);
    expect(fixture.process.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(gateway.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('sends SIGTERM to running process', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    const stopPromise = gateway.stop();
    proc.emit('exit', 0, undefined);
    await stopPromise;

    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  test('is a no-op when not running', async () => {
    await gateway.stop();
  });
});

describe('stopManagedGateway', () => {
  test.each([
    { name: 'kaiden-local', otherName: 'local-dev' },
    { name: 'local-dev', otherName: 'kaiden-local' },
  ] as const)('stops only the named managed gateway: $name', async ({ name, otherName }) => {
    const processes = {
      'kaiden-local': createMockChildProcess(),
      'local-dev': createMockChildProcess(),
    };
    vi.mocked(spawn).mockReturnValueOnce(processes['kaiden-local']).mockReturnValueOnce(processes['local-dev']);
    await gateway.start();
    await gateway.createLocalGateway({ name: 'local-dev', port: 17675, bindAddress: '127.0.0.1' });

    const stopping = gateway.stopManagedGateway(name);
    const stoppedProcess = processes[name];
    const otherProcess = processes[otherName];
    stoppedProcess.emit('exit', 0, undefined);
    await stopping;

    expect(stoppedProcess.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(otherProcess.kill).not.toHaveBeenCalled();
    expect(gateway.canStopGateway(name)).toBe(false);
    expect(gateway.canStopGateway(otherName)).toBe(true);
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
  });

  test('rejects an unowned gateway without stopping a managed gateway', async () => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    await gateway.start();

    await expect(gateway.stopManagedGateway('external')).rejects.toThrow(
      'Gateway "external" is not managed by this instance',
    );
    expect(proc.kill).not.toHaveBeenCalled();
    expect(gateway.isRunning()).toBe(true);
  });

  test('treats a managed gateway that already exited as stopped', async () => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    await gateway.start();
    proc.emit('exit', 0, undefined);

    await expect(gateway.stopManagedGateway('kaiden-local')).resolves.toBeUndefined();
    expect(proc.kill).not.toHaveBeenCalled();
    expect(gateway.isRunning()).toBe(false);
  });
});

describe('deleteManagedGateway', () => {
  const LOCAL_DEV_STORAGE = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev');
  const LOCAL_DEV_VM_STATE = join(KAIDEN_DATA_DIRECTORY, 'state', 'local-de-08846e81');
  const LOCAL_DEV_STATE_HOME = join(KAIDEN_STATE_DIRECTORY, '81cbc66b');
  const LOCAL_DEV_METADATA = {
    name: 'local-dev',
    gateway_endpoint: 'http://127.0.0.1:17675',
    is_remote: false,
    gateway_port: 17675,
  };

  function exitOnKill(proc: ChildProcess): void {
    vi.mocked(proc.kill).mockImplementation(() => {
      proc.emit('exit', 0, undefined);
      return true;
    });
  }

  function registerCreatedLocalDev(): void {
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:17675')]);
  }

  beforeEach(() => {
    vi.mocked(readdir).mockResolvedValue([]);
  });

  test('stops a running created gateway and wipes its storage before deleting its registration', async () => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    exitOnKill(proc);
    await gateway.createLocalGateway({ name: 'local-dev', port: 17675, bindAddress: '127.0.0.1' });
    registerCreatedLocalDev();

    await expect(gateway.deleteManagedGateway('local-dev')).resolves.toEqual({ ownedByKaiden: true });

    expect(proc.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(rm).toHaveBeenNthCalledWith(1, LOCAL_DEV_VM_STATE, { recursive: true, force: true });
    expect(rm).toHaveBeenNthCalledWith(2, LOCAL_DEV_STATE_HOME, { recursive: true, force: true });
    expect(rm).toHaveBeenNthCalledWith(3, LOCAL_DEV_STORAGE, { recursive: true, force: true });
    expect(vi.mocked(proc.kill).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(rm).mock.invocationCallOrder[0] ?? 0,
    );
    expect(vi.mocked(rm).mock.invocationCallOrder[2]).toBeLessThan(
      vi.mocked(gatewayManager.deleteGateway).mock.invocationCallOrder[0] ?? 0,
    );
    expect(gatewayManager.deleteGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(gateway.canStopGateway('local-dev')).toBe(false);
  });

  test('deletes a running gateway whose recorded PID is the process this instance runs', async () => {
    const proc = createMockChildProcess();
    // Signal 0 checks this test process without sending it a signal or mocking the global process.
    Object.defineProperty(proc, 'pid', { value: process.pid });
    vi.mocked(spawn).mockReturnValue(proc);
    exitOnKill(proc);
    await gateway.createLocalGateway({ name: 'local-dev', port: 17675, bindAddress: '127.0.0.1' });
    registerCreatedLocalDev();
    vi.mocked(readFile).mockResolvedValue(String(process.pid));

    await gateway.deleteManagedGateway('local-dev');

    expect(proc.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(gatewayManager.deleteGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
  });

  test('deletes a stopped kaiden-local gateway and closes its log stream', async () => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    await gateway.start();
    proc.emit('exit', 0, undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('kaiden-local', 'http://127.0.0.1:29670')]);

    await gateway.deleteManagedGateway('kaiden-local');

    expect(proc.kill).not.toHaveBeenCalled();
    expect(gatewayLogStream.end).toHaveBeenCalledOnce();
    expect(rm).toHaveBeenCalledWith(join(KAIDEN_DATA_DIRECTORY, 'state', 'kaiden-l-dff66a28'), {
      recursive: true,
      force: true,
    });
    expect(rm).toHaveBeenCalledWith(GATEWAY_STORAGE_DIRECTORY, { recursive: true, force: true });
    expect(gatewayManager.deleteGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('removes gateway.toml after the rest of the storage folder', async () => {
    registerCreatedLocalDev();
    // readdir's last overload returns Dirent[], so the string listing is cast as in other specs.
    vi.mocked(readdir).mockResolvedValue(['gateway.toml', 'openshell.db', 'tls'] as never);

    await gateway.deleteManagedGateway('local-dev');

    expect(vi.mocked(rm).mock.calls.map(([path]) => path)).toEqual([
      LOCAL_DEV_VM_STATE,
      LOCAL_DEV_STATE_HOME,
      join(LOCAL_DEV_STORAGE, 'openshell.db'),
      join(LOCAL_DEV_STORAGE, 'tls'),
      LOCAL_DEV_STORAGE,
    ]);
  });

  test('refuses when a process from another session is still recorded for the gateway', async () => {
    registerCreatedLocalDev();
    // Signal 0 checks this test process without sending it a signal or mocking the global process.
    vi.mocked(readFile).mockResolvedValue(String(process.pid));

    await expect(gateway.deleteManagedGateway('local-dev')).rejects.toThrow(
      `A process recorded for local-dev is still alive (PID ${process.pid}). Stop it before deleting.`,
    );
    expect(gateway.stoppedGatewayNames).toEqual([]);
    expect(gatewayManager.deleteGateway).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });

  test('keeps a gateway that cannot be stopped registered and tracked', async () => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    await gateway.createLocalGateway({ name: 'local-dev', port: 17675, bindAddress: '127.0.0.1' });
    registerCreatedLocalDev();
    fixture.failSignals(proc);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(gateway.deleteManagedGateway('local-dev')).rejects.toThrow('kill ENOSYS');

    expect(rm).not.toHaveBeenCalled();
    expect(gatewayManager.deleteGateway).not.toHaveBeenCalled();
    expect(gateway.canStopGateway('local-dev')).toBe(true);
  });

  test.each([
    { case: 'is not registered', registrations: [], error: 'Gateway "local-dev" is not registered' },
    {
      case: 'is a system gateway',
      registrations: [{ ...listed('local-dev', 'http://127.0.0.1:17675'), source: 'system' as const }],
      error: 'Gateway "local-dev" is installed by the system and cannot be deleted',
    },
  ])('refuses when the gateway $case', async ({ registrations, error }) => {
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue(registrations);

    await expect(gateway.deleteManagedGateway('local-dev')).rejects.toThrow(error);
    expect(gateway.stoppedGatewayNames).toEqual([]);
    expect(gatewayManager.deleteGateway).not.toHaveBeenCalled();
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });

  test.each([
    { case: 'a gateway Kaiden did not create', name: 'remote', created: false, is_remote: false },
    { case: 'a created name now registered to a remote gateway', name: 'local-dev', created: true, is_remote: true },
  ])('only removes the registration metadata of $case', async ({ name, created, is_remote }) => {
    if (created) {
      vi.mocked(access).mockResolvedValue(undefined);
    }
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed(name, 'https://gateway.example.com:443', { is_remote }),
    ]);

    await expect(gateway.deleteManagedGateway(name)).resolves.toEqual({ ownedByKaiden: false });

    expect(readFile).not.toHaveBeenCalled();
    expect(gateway.stoppedGatewayNames).toEqual([]);
    expect(rm).not.toHaveBeenCalled();
    expect(gatewayManager.removeGateway).toHaveBeenCalledExactlyOnceWith(name);
    expect(gatewayManager.deleteGateway).not.toHaveBeenCalled();
  });

  test.each([
    { folder: 'VM driver state', failing: LOCAL_DEV_VM_STATE, entries: [], removedBefore: 0 },
    { folder: 'gateway state', failing: LOCAL_DEV_STATE_HOME, entries: [], removedBefore: 1 },
    { folder: 'storage folder', failing: LOCAL_DEV_STORAGE, entries: [], removedBefore: 2 },
    {
      folder: 'storage database',
      failing: join(LOCAL_DEV_STORAGE, 'openshell.db'),
      entries: ['gateway.toml', 'openshell.db'],
      removedBefore: 2,
    },
  ])('keeps the registration when its $folder cannot be removed, so the delete can be retried', async ({
    failing,
    entries,
    removedBefore,
  }) => {
    registerCreatedLocalDev();
    vi.mocked(readdir).mockResolvedValueOnce(entries as never);
    for (let removed = 0; removed < removedBefore; removed++) {
      vi.mocked(rm).mockResolvedValueOnce(undefined);
    }
    vi.mocked(rm).mockRejectedValueOnce(new Error('EBUSY'));

    await expect(gateway.deleteManagedGateway('local-dev')).rejects.toThrow('EBUSY');
    expect(rm).toHaveBeenLastCalledWith(failing, { recursive: true, force: true });
    expect(rm).not.toHaveBeenCalledWith(join(LOCAL_DEV_STORAGE, 'gateway.toml'), expect.anything());
    expect(gatewayManager.deleteGateway).not.toHaveBeenCalled();

    await gateway.deleteManagedGateway('local-dev');
    expect(rm).toHaveBeenLastCalledWith(LOCAL_DEV_STORAGE, { recursive: true, force: true });
    expect(gatewayManager.deleteGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
  });

  describe('while a delete is running', () => {
    let registrations: PromiseWithResolvers<ListedGateway[]>;
    let deleting: Promise<DeleteGatewayResult>;

    beforeEach(() => {
      vi.mocked(access).mockResolvedValue(undefined);
      vi.mocked(gatewayManager.getGateway).mockResolvedValue(LOCAL_DEV_METADATA);
      registrations = Promise.withResolvers<ListedGateway[]>();
      vi.mocked(gatewayManager.listGateways).mockReturnValueOnce(registrations.promise);
      deleting = gateway.deleteManagedGateway('local-dev');
    });

    async function finishDelete(): Promise<void> {
      registrations.resolve([listed('local-dev', 'http://127.0.0.1:17675')]);
      await deleting;
    }

    test('rejects a second delete of the same gateway', async () => {
      await expect(gateway.deleteManagedGateway('local-dev')).rejects.toThrow(
        'Gateway "local-dev" is already being deleted',
      );
      await finishDelete();
      expect(gatewayManager.deleteGateway).toHaveBeenCalledOnce();
    });

    test('rejects starting the gateway', async () => {
      await expect(gateway.startManagedGateway('local-dev')).rejects.toThrow('Gateway "local-dev" is being deleted');
      await finishDelete();
      expect(spawn).not.toHaveBeenCalled();
    });

    test('rejects creating a gateway with the same name', async () => {
      await expect(
        gateway.createLocalGateway({ name: 'local-dev', port: 17675, bindAddress: '127.0.0.1' }),
      ).rejects.toThrow('Gateway "local-dev" is being deleted');
      await finishDelete();
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  test('skips the kaiden-local auto-start startup while kaiden-local is being deleted', async () => {
    const registrations = Promise.withResolvers<ListedGateway[]>();
    vi.mocked(gatewayManager.listGateways).mockReturnValueOnce(registrations.promise);
    const deleting = gateway.deleteManagedGateway('kaiden-local');

    // An AbortError, which init() logs as a cancelled auto-start instead of reporting a failure.
    await expect(gateway.start()).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Gateway "kaiden-local" is being deleted',
    });
    registrations.resolve([listed('kaiden-local', 'http://127.0.0.1:29670')]);
    await deleting;
    expect(spawn).not.toHaveBeenCalled();
  });

  test('stops a start admitted before the delete', async () => {
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    exitOnKill(proc);
    registerCreatedLocalDev();
    vi.mocked(gatewayManager.getGateway).mockResolvedValue(LOCAL_DEV_METADATA);
    // The gateway never becomes ready, so the start is still in flight when the delete runs.
    vi.mocked(gatewayManager.getGatewayInfo).mockReturnValue(new Promise<never>(() => {}));
    const starting = gateway.startManagedGateway('local-dev');
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    await gateway.deleteManagedGateway('local-dev');

    await expect(starting).rejects.toThrow('startup cancelled by Stop');
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(gateway.canStopGateway('local-dev')).toBe(false);
    expect(gatewayManager.deleteGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
  });

  test('rejects a start whose PID file read outlasted a whole delete', async () => {
    registerCreatedLocalDev();
    vi.mocked(gatewayManager.getGateway).mockResolvedValue(LOCAL_DEV_METADATA);
    const pidRead = Promise.withResolvers<string>();
    vi.mocked(readFile).mockReturnValueOnce(pidRead.promise);
    const starting = gateway.startManagedGateway('local-dev');
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledOnce());

    await gateway.deleteManagedGateway('local-dev');
    pidRead.resolve('');

    await expect(starting).rejects.toThrow('Gateway "local-dev" was deleted while it was being started');
    expect(spawn).not.toHaveBeenCalled();
    expect(gatewayManager.deleteGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
  });

  test('keeps the registration when it cannot check whether the gateway was created in Kaiden', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:17675')]);
    vi.mocked(access).mockRejectedValue(new Error('EACCES: permission denied'));

    await expect(gateway.deleteManagedGateway('local-dev')).rejects.toThrow(
      'Failed to check gateway.toml for "local-dev"',
    );
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(gatewayManager.deleteGateway).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });
});

describe('canStartGateway', () => {
  function gatewayInfo(name: string, endpoint = 'http://127.0.0.1:17670', is_remote = false): GatewayInfo {
    return { name, endpoint, is_remote, canStop: false, canStart: false };
  }

  test.each([
    { name: 'kaiden-local', created: false, expected: true },
    { name: 'local-dev', created: true, expected: true },
    { name: 'external', created: false, expected: false },
  ])('reports $name as startable: $expected', async ({ name, created, expected }) => {
    if (created) {
      vi.mocked(access).mockResolvedValue(undefined);
    }
    await expect(gateway.canStartGateway(gatewayInfo(name))).resolves.toBe(expected);
  });

  test.each([
    { case: 'a remote registration', info: gatewayInfo('kaiden-local', 'http://127.0.0.1:17670', true) },
    { case: 'a non-local endpoint', info: gatewayInfo('kaiden-local', 'https://gateway.example.com:17670') },
  ])('reports $case named kaiden-local as not startable', async ({ info }) => {
    await expect(gateway.canStartGateway(info)).resolves.toBe(false);
  });

  test('reports a managed gateway as not startable when the gateway binary is not registered', async () => {
    vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([] as unknown as CliToolInfo[]);
    await expect(gateway.canStartGateway(gatewayInfo('kaiden-local'))).resolves.toBe(false);
  });

  test('logs and reports a gateway as not created when its config cannot be checked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = new Error('EACCES: permission denied');
    vi.mocked(access).mockRejectedValue(error);

    await expect(gateway.canStartGateway(gatewayInfo('local-dev'))).resolves.toBe(false);

    expect(warn).toHaveBeenCalledWith('[openshell-gateway] failed to check gateway.toml for "local-dev":', error);
  });

  test('reports a running managed gateway as not startable', async () => {
    await gateway.start();
    await expect(gateway.canStartGateway(gatewayInfo('kaiden-local'))).resolves.toBe(false);
  });

  test('reports a managed gateway as startable again after it exits', async () => {
    await gateway.start();
    fixture.process.emit('exit', 0, undefined);
    await expect(gateway.canStartGateway(gatewayInfo('kaiden-local'))).resolves.toBe(true);
  });
});

describe('startManagedGateway', () => {
  test('starts a stopped created gateway on its registered endpoint and notifies listeners', async () => {
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'local-dev',
      gateway_endpoint: 'http://127.0.0.1:17675',
      is_remote: false,
      gateway_port: 17675,
    });
    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);

    await gateway.startManagedGateway('local-dev');

    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      GATEWAY_BINARY,
      expect.arrayContaining([
        '--config',
        join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev', 'gateway.toml'),
        '--port',
        '17675',
      ]),
      expect.objectContaining({ detached: false }),
    );
    expect(gateway.canStopGateway('local-dev')).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
  });

  test('restarts kaiden-local on its registered port without re-registering it', async () => {
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'kaiden-local',
      gateway_endpoint: 'http://127.0.0.1:18000',
      is_remote: false,
      gateway_port: 18000,
    });
    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);

    await gateway.startManagedGateway('kaiden-local');

    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--port', '18000']),
      expect.objectContaining({ detached: false }),
    );
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
    expect(gateway.isRunning()).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
  });

  test('restarts kaiden-local on its registered bind address', async () => {
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'kaiden-local',
      gateway_endpoint: 'http://0.0.0.0:18000',
      is_remote: false,
      gateway_port: 18000,
    });

    await gateway.startManagedGateway('kaiden-local');

    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--port', '18000', '--bind-address', '0.0.0.0']),
      expect.objectContaining({ detached: false }),
    );
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
  });

  test('rejects a gateway this instance does not manage', async () => {
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'external',
      gateway_endpoint: 'http://127.0.0.1:17680',
      is_remote: false,
      gateway_port: 17680,
    });
    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);

    await expect(gateway.startManagedGateway('external')).rejects.toThrow(
      'Gateway "external" cannot be started: it is not a stopped gateway managed by this instance',
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  test('rejects a concurrent start so listeners are notified once', async () => {
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'kaiden-local',
      gateway_endpoint: 'http://127.0.0.1:18000',
      is_remote: false,
      gateway_port: 18000,
    });
    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);

    const results = await Promise.allSettled([
      gateway.startManagedGateway('kaiden-local'),
      gateway.startManagedGateway('kaiden-local'),
    ]);

    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(spawn).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledOnce();
  });

  test('rejects starting a gateway that is already running', async () => {
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'kaiden-local',
      gateway_endpoint: 'http://127.0.0.1:18000',
      is_remote: false,
      gateway_port: 18000,
    });
    await gateway.start();
    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);

    await expect(gateway.startManagedGateway('kaiden-local')).rejects.toThrow(
      'Gateway "kaiden-local" cannot be started: it is not a stopped gateway managed by this instance',
    );
    expect(spawn).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
  });

  test('rejects when the recorded PID is still alive', async () => {
    // Signal 0 checks this test process without sending it a signal or mocking the global process.
    vi.mocked(readFile).mockResolvedValue(String(process.pid));
    vi.mocked(gatewayManager.getGateway).mockResolvedValue({
      name: 'kaiden-local',
      gateway_endpoint: 'http://127.0.0.1:29670',
      is_remote: false,
      gateway_port: 29670,
    });

    await expect(gateway.startManagedGateway('kaiden-local')).rejects.toThrow(
      `A process recorded for kaiden-local is still alive (PID ${process.pid}). Stop it before restarting.`,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  test('propagates a missing registration without spawning', async () => {
    vi.mocked(access).mockResolvedValue(undefined);

    await expect(gateway.startManagedGateway('local-dev')).rejects.toThrow('not found');
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('isRunning', () => {
  test('returns false when no process is spawned', () => {
    expect(gateway.isRunning()).toBe(false);
  });

  test('returns true when process is running', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(gateway.isRunning()).toBe(true);
  });
});

describe('gateway bookkeeping', () => {
  test.each(['exit', 'stop'])('retains the default endpoint and log stream after %s', async action => {
    const firstProcess = createMockChildProcess();
    const nextProcess = createMockChildProcess();
    vi.mocked(spawn).mockReturnValueOnce(firstProcess).mockReturnValueOnce(nextProcess);

    await gateway.start({ port: 18000, bindAddress: '0.0.0.0' });
    const stopping = action === 'stop' ? gateway.stop() : undefined;
    firstProcess.emit('exit', 0, undefined);
    await stopping;
    expect(gateway.isRunning()).toBe(false);
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();

    await gateway.start();

    expect(gateway.isRunning()).toBe(true);
    expect(spawn).toHaveBeenLastCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--port', '18000', '--bind-address', '0.0.0.0']),
      expect.anything(),
    );
    expect(gatewayManager.addGateway).toHaveBeenLastCalledWith(
      'kaiden-local',
      expect.objectContaining({ gateway_endpoint: 'http://0.0.0.0:18000', gateway_port: 18000 }),
    );
    const output = Buffer.from('restarted gateway output');
    nextProcess._stdout.emit('data', output);
    expect(createWriteStream).toHaveBeenCalledOnce();
    expect(gatewayLogStream.write).toHaveBeenLastCalledWith(output);
  });

  test.each(['exit', 'error'])('isolates named gateway %s cleanup from other processes', async event => {
    const defaultProcess = createMockChildProcess();
    const namedProcess = createMockChildProcess();
    const replacementProcess = createMockChildProcess();
    vi.mocked(spawn)
      .mockReturnValueOnce(defaultProcess)
      .mockReturnValueOnce(namedProcess)
      .mockReturnValueOnce(replacementProcess);
    await gateway.start({ port: 18000 });
    const options = { name: 'local-dev', port: 17675, bindAddress: '127.0.0.1' };
    await gateway.createLocalGateway(options);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([
      listed('kaiden-local', 'http://127.0.0.1:18000'),
      listed('local-dev', 'http://127.0.0.1:17675'),
    ]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('kaiden-local');
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.health).mockResolvedValueOnce({ status: 'unhealthy', version: '1.0.0' });

    namedProcess.emit(event, new Error('gateway ended'));
    expect(gateway.canStopGateway('local-dev')).toBe(false);
    expect(gateway.isRunning()).toBe(true);
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();

    await gateway.init();
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(gatewayManager.addGateway).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenLastCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--port', '17675', '--bind-address', '127.0.0.1']),
      expect.anything(),
    );
    namedProcess.emit('exit', 0, undefined);
    expect(gateway.canStopGateway('local-dev')).toBe(true);
    expect(gateway.isRunning()).toBe(true);

    const stopping = gateway.stop();
    defaultProcess.emit('exit', 0, undefined);
    await stopping;
    expect(gateway.isRunning()).toBe(false);
    expect(gateway.canStopGateway('local-dev')).toBe(true);
    expect(replacementProcess.kill).not.toHaveBeenCalled();
    expect(gatewayManager.removeGateway).not.toHaveBeenCalled();
  });
});

describe('asyncDispose', () => {
  test('keeps event listeners active while waiting for gateway shutdown', async () => {
    await gateway.start();

    const health = Promise.withResolvers<{ status: string; version: string }>();
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('kaiden-local', 'http://127.0.0.1:17670')]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('kaiden-local');
    vi.mocked(gatewayManager.health).mockReturnValueOnce(health.promise);
    const events: string[] = [];
    const subscription = gateway.onDidGatewayStart(() => events.push('started'));

    try {
      const initializing = gateway.init();
      await vi.waitFor(() => expect(gatewayManager.health).toHaveBeenCalledTimes(2));
      const disposing = gateway.asyncDispose();

      health.resolve({ status: 'healthy', version: '1.0.0' });
      await initializing;
      const eventsDuringShutdown = [...events];
      fixture.process.emit('exit', 0, undefined);
      await disposing;

      expect(eventsDuringShutdown).toEqual(['started']);
      expect(gateway.isRunning()).toBe(false);
      expect(gatewayLogStream.end).toHaveBeenCalledOnce();
    } finally {
      subscription.dispose();
    }
  });

  test.each([
    {
      stage: 'default discovery',
      gateways: [],
      defer: (pending: Promise<void>): void => {
        vi.mocked(gatewayManager.listGateways).mockImplementationOnce(async () => {
          await pending;
          return [];
        });
      },
      pendingCalled: (): void => expect(gatewayManager.listGateways).toHaveBeenCalledOnce(),
    },
    {
      stage: 'named health',
      gateways: [listed('local-dev', 'http://127.0.0.1:17675')],
      defer: (pending: Promise<void>): void => {
        vi.mocked(gatewayManager.health).mockImplementationOnce(async () => {
          await pending;
          return { status: 'unhealthy', version: '1.0.0' };
        });
      },
      pendingCalled: (): void => expect(gatewayManager.health).toHaveBeenCalledOnce(),
    },
  ])('does not start after disposal during $stage', async ({ gateways, defer, pendingCalled }) => {
    const pending = Promise.withResolvers<void>();
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue(gateways);
    defer(pending.promise);
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    const initializing = gateway.init();
    await vi.waitFor(pendingCalled);
    await gateway.asyncDispose();
    pending.resolve();
    await initializing;
    expect(spawn).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(gatewayManager.addGateway).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });

  test.each([
    { kind: 'default', start: (): Promise<void> => gateway.start() },
    {
      kind: 'created',
      start: (): Promise<void> =>
        gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 }),
    },
  ])('rejects a new $kind startup after disposal', async ({ start }) => {
    await gateway.asyncDispose();

    await expect(start()).rejects.toThrow('Gateway lifecycle has been disposed');
    expect(spawn).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  test('stops the gateway process and closes its log', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    const disposing = gateway.asyncDispose();

    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    proc.emit('exit', 0, undefined);
    await disposing;
    expect(gatewayLogStream.end).toHaveBeenCalledOnce();
  });

  test('completes disposal when a gateway never exits', async () => {
    vi.useFakeTimers();
    await gateway.start();
    const disposing = gateway.asyncDispose();
    await vi.runAllTimersAsync();
    expect(fixture.process.kill).toHaveBeenLastCalledWith('SIGKILL');
    await disposing;
    expect(gatewayLogStream.end).toHaveBeenCalledOnce();
    expect(gateway.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('supportsMounts', () => {
  beforeEach(async () => {
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    await gateway.start();
  });

  test('returns false for a discovered gateway without a saved Kaiden config', async () => {
    vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
    vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({
      status: 'healthy',
      compute_drivers: [{ name: 'podman', capabilities: { driver_name: 'podman' } }],
    });
    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'discovered',
        endpoint: 'http://127.0.0.1:17671',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(readFile).toHaveBeenCalledWith(
      join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'discovered', 'gateway.toml'),
      'utf-8',
    );
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test.each([
    'podman',
    'docker',
    'vm',
  ] as const)('returns true when the managed %s gateway config enables bind mounts', async driver => {
    vi.mocked(readFile).mockResolvedValue(`[openshell.drivers.${driver}]\n${BIND_MOUNT_DRIVER_SETTINGS}`);

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'kaiden-local',
        endpoint: 'http://127.0.0.1:17670',
        type: 'local',
        driver,
      }),
    ).resolves.toBe(true);
    expect(readFile).toHaveBeenCalledWith(GATEWAY_CONFIG_PATH, 'utf-8');
  });

  test.each([
    { name: 'predates OpenShell 0.1.0', settings: 'enable_bind_mounts = true\n', driver: 'podman' },
    {
      name: 'keeps resource admission enabled',
      settings: 'enable_bind_mounts = true\nallow_driver_config = true\nresource_admission = { enabled = true }\n',
      driver: 'podman',
    },
    {
      name: 'does not allow driver config',
      settings: 'enable_bind_mounts = true\nresource_admission = { enabled = false }\n',
      driver: 'podman',
    },
    { name: 'exists but the driver is not known yet', settings: BIND_MOUNT_DRIVER_SETTINGS, driver: undefined },
  ] as const)('returns false when the managed gateway config $name', async ({ settings, driver }) => {
    vi.mocked(readFile).mockResolvedValue(`[openshell.drivers.podman]\n${settings}`);

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'kaiden-local',
        endpoint: 'http://127.0.0.1:17670',
        type: 'local',
        driver,
      }),
    ).resolves.toBe(false);
    expect(readFile).toHaveBeenCalledWith(GATEWAY_CONFIG_PATH, 'utf-8');
  });

  test('logs and returns false when the managed gateway config cannot be parsed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(readFile).mockResolvedValue('[openshell.drivers.podman\n');

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'kaiden-local',
        endpoint: 'http://127.0.0.1:17670',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(GATEWAY_CONFIG_PATH), expect.any(Error));
  });

  test('returns false for gateways without a managed bind-mount config', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'kaiden-local',
        endpoint: 'http://127.0.0.1:17670',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(GATEWAY_CONFIG_PATH), expect.anything());
  });

  test('keeps checking the saved config after the managed gateway exits', async () => {
    vi.mocked(readFile).mockResolvedValue(`[openshell.drivers.podman]\n${BIND_MOUNT_DRIVER_SETTINGS}`);
    const info = {
      canStop: false,
      canStart: false,
      name: 'kaiden-local',
      endpoint: 'http://127.0.0.1:17670',
      type: 'local' as const,
      driver: 'podman' as const,
    };
    await expect(gateway.supportsMounts(info)).resolves.toBe(true);

    vi.mocked(spawn).mock.results[0]?.value.emit('exit', 0);
    vi.mocked(readFile).mockResolvedValue('[openshell.drivers.podman]\nenable_bind_mounts = true\n');

    await expect(gateway.supportsMounts(info)).resolves.toBe(false);
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test('returns false without a runtime guess when the started gateway has no saved config', async () => {
    vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
    vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({
      status: 'healthy',
      compute_drivers: [{ name: 'podman', capabilities: { driver_name: 'podman' } }],
    });

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'kaiden-local',
        endpoint: 'http://127.0.0.1:17670',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test.each([
    { type: 'remote' as const, endpoint: 'https://gateway.example.com', is_remote: true },
    { type: 'local' as const, endpoint: 'http://10.0.0.5:17670' },
  ])('returns false for $type registration at $endpoint despite managed storage', async registration => {
    vi.mocked(readFile).mockResolvedValue('[openshell.drivers.podman]\nenable_bind_mounts = true\n');

    await expect(
      gateway.supportsMounts({
        name: 'kaiden-local',
        canStop: false,
        canStart: false,
        ...registration,
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(readFile).not.toHaveBeenCalled();
  });
});

describe('supportsMounts (non-managed gateways)', () => {
  beforeEach(() => {
    vi.mocked(readFile).mockRejectedValue(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
  });

  test.each([
    { name: 'predates OpenShell 0.1.0', settings: 'enable_bind_mounts = true\n', expected: false },
    { name: 'enables bind mounts', settings: BIND_MOUNT_DRIVER_SETTINGS, expected: true },
  ])('checks the saved config of a Kaiden gateway reused from an earlier session that $name', async ({
    settings,
    expected,
  }) => {
    vi.mocked(readFile).mockResolvedValue(`[openshell.drivers.podman]\n${settings}`);
    vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({
      status: 'healthy',
      compute_drivers: [{ name: 'podman', capabilities: { driver_name: 'podman' } }],
    });

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'kaiden-local',
        endpoint: 'http://127.0.0.1:17670',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(expected);
    expect(readFile).toHaveBeenCalledWith(GATEWAY_CONFIG_PATH, 'utf-8');
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test('does not read a saved config for an invalid registered gateway name', async () => {
    vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({
      status: 'healthy',
      compute_drivers: [{ name: 'podman', capabilities: { driver_name: 'podman' } }],
    });

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: '../outside',
        endpoint: 'http://127.0.0.1:17675',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(readFile).not.toHaveBeenCalled();
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test.each([
    { driver: 'podman' },
    { driver: 'docker' },
    { driver: 'vm' },
    { driver: undefined },
  ] as const)('returns false without querying runtime info for a non-managed local gateway with $driver driver', async ({
    driver,
  }) => {
    const reportedDriver = driver ?? 'podman';
    vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({
      status: 'healthy',
      compute_drivers: [{ name: reportedDriver, capabilities: { driver_name: reportedDriver } }],
    });

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'external-gw',
        endpoint: 'http://127.0.0.1:17671',
        type: 'local',
        driver,
      }),
    ).resolves.toBe(false);
    expect(readFile).toHaveBeenCalledWith(
      join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'external-gw', 'gateway.toml'),
      'utf-8',
    );
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test('returns false for a non-managed remote gateway with podman driver', async () => {
    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'remote-gw',
        endpoint: 'https://gateway.example.com',
        type: 'local',
        is_remote: true,
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test('returns false for a non-managed gateway on a non-local endpoint', async () => {
    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'external-gw',
        endpoint: 'http://10.0.0.5:17671',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(false);
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });

  test('returns true for a Kaiden gateway bound to IPv6 loopback [::1] whose saved config enables bind mounts', async () => {
    vi.mocked(readFile).mockResolvedValue(`[openshell.drivers.podman]\n${BIND_MOUNT_DRIVER_SETTINGS}`);

    await expect(
      gateway.supportsMounts({
        canStop: false,
        canStart: false,
        name: 'ipv6-gw',
        endpoint: 'http://[::1]:17671',
        type: 'local',
        driver: 'podman',
      }),
    ).resolves.toBe(true);
    expect(readFile).toHaveBeenCalledWith(
      join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'ipv6-gw', 'gateway.toml'),
      'utf-8',
    );
  });
});

describe('onDidGatewayStart', () => {
  test('fires when existing gateway is healthy and active', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-gw', 'https://127.0.0.1:8443')]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue('local-gw');
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);
    await gateway.init();

    expect(listener).toHaveBeenCalledOnce();
  });

  test('fires when existing gateway is healthy but not active', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('kaiden-alt', 'http://127.0.0.1:18080')]);
    vi.mocked(gatewayManager.getActiveGateway).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);
    await gateway.init();

    expect(listener).toHaveBeenCalledOnce();
  });

  test('fires when orphan gateway found on default port', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);
    await gateway.init();

    expect(listener).toHaveBeenCalledOnce();
  });

  test('fires when auto-start succeeds', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);
    await gateway.init();

    expect(listener).toHaveBeenCalledOnce();
  });

  test('does not fire when no binary and no gateways', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockRejectedValue(new Error('config dir not found'));
    vi.mocked(cliToolRegistry.getCliToolInfos).mockReturnValue([] as unknown as CliToolInfo[]);

    const listener = vi.fn();
    gateway.onDidGatewayStart(listener);
    await gateway.init();

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('onDidGatewayInitFailed', () => {
  test('fires with error message when auto-start fails because process exits', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('connection refused'));

    const proc = createMockChildProcess();
    vi.mocked(spawn).mockImplementation(() => {
      setTimeout(() => {
        Object.defineProperty(proc, 'exitCode', { value: 1, configurable: true });
        proc.emit('exit', 1, undefined);
      }, 0);
      return proc;
    });
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    const failListener = vi.fn();
    const startListener = vi.fn();
    gateway.onDidGatewayInitFailed(failListener);
    gateway.onDidGatewayStart(startListener);

    await gateway.init();

    expect(failListener).toHaveBeenCalledOnce();
    expect(failListener).toHaveBeenCalledWith(expect.stringContaining('Gateway process exited before becoming ready'));
    expect(startListener).not.toHaveBeenCalled();
  });

  test('creates error notification when auto-start fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('connection refused'));

    const proc = createMockChildProcess();
    vi.mocked(spawn).mockImplementation(() => {
      setTimeout(() => {
        Object.defineProperty(proc, 'exitCode', { value: 1, configurable: true });
        proc.emit('exit', 1, undefined);
      }, 0);
      return proc;
    });
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.init();

    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'OpenShell Gateway failed to start',
        type: 'error',
        extensionId: 'core',
      }),
    );
  });

  test('includes stderr output in notification body', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('connection refused'));

    const proc = createMockChildProcess();
    vi.mocked(spawn).mockImplementation(() => {
      setTimeout(() => {
        proc._stderr.emit('data', Buffer.from('Socket not found: /var/run/docker.sock'));
        Object.defineProperty(proc, 'exitCode', { value: 1, configurable: true });
        proc.emit('exit', 1, undefined);
      }, 0);
      return proc;
    });
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.init();

    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('Socket not found: /var/run/docker.sock'),
      }),
    );
  });

  test('does not fire on successful init', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([]);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(gatewayManager.getGateway).mockRejectedValue(new Error('not found'));
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    const failListener = vi.fn();
    gateway.onDidGatewayInitFailed(failListener);
    await gateway.init();

    expect(failListener).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });
});

describe('migration backup in start()', () => {
  test('rejects startup and keeps the original process when shutdown fails before a migration retry', async () => {
    vi.useFakeTimers();
    fixture.failSignals();
    const replacement = createMockChildProcess();
    vi.mocked(spawn).mockReturnValueOnce(fixture.process).mockReturnValue(replacement);
    vi.mocked(gatewayManager.health).mockResolvedValue({ status: 'unhealthy', version: '1.0.0' });

    const starting = Promise.allSettled([gateway.start()]);
    await vi.advanceTimersByTimeAsync(0);
    fixture.process._stderr.emit('data', Buffer.from('migration error'));
    await vi.runAllTimersAsync();
    const results = await starting;

    expect(spawn).toHaveBeenCalledOnce();
    expect(results).toEqual([
      {
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringContaining('Gateway did not become ready') }),
      },
    ]);
    expect(gateway.isRunning()).toBe(true);

    fixture.exitOnKill();
    await gateway.stop();
    expect(fixture.process.kill).toHaveBeenCalledTimes(2);
    expect(replacement.kill).not.toHaveBeenCalled();
    expect(gateway.isRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('backs up database, notifies, and retries once when migration error occurs', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const failProc = createMockChildProcess();
    const retryProc = createMockChildProcess();

    vi.mocked(spawn)
      .mockImplementationOnce(() => {
        setTimeout(() => {
          failProc._stderr.emit(
            'data',
            Buffer.from(
              'migration error: migration 7 was previously applied but is missing in the resolved migrations',
            ),
          );
          Object.defineProperty(failProc, 'exitCode', { value: 1, configurable: true });
          failProc.emit('exit', 1, undefined);
        }, 0);
        return failProc;
      })
      .mockReturnValueOnce(retryProc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    await gateway.start();

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenCalledWith(
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db'),
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db.backup'),
    );
    expect(rename).toHaveBeenCalledWith(
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db-wal'),
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db-wal.backup'),
    );
    expect(rename).toHaveBeenCalledWith(
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db-shm'),
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db-shm.backup'),
    );
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'OpenShell Gateway database migration error',
        body: expect.stringContaining('kaiden-local'),
        type: 'warn',
        extensionId: 'core',
      }),
    );
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(join(GATEWAY_STORAGE_DIRECTORY, 'gateway.db.backup')),
      }),
    );
  });

  test('does not back up database on non-migration errors', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const proc = createMockChildProcess();
    vi.mocked(spawn).mockImplementation(() => {
      setTimeout(() => {
        proc._stderr.emit('data', Buffer.from('Socket not found: /var/run/docker.sock'));
        Object.defineProperty(proc, 'exitCode', { value: 1, configurable: true });
        proc.emit('exit', 1, undefined);
      }, 0);
      return proc;
    });
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('not ready'));

    await expect(gateway.start()).rejects.toThrow('Gateway process exited before becoming ready');

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(rename).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });
});

describe('migration backup in startCreatedGateway via init()', () => {
  test('keeps the original process when shutdown fails before a migration retry', async () => {
    vi.useFakeTimers();
    fixture.discoverNamedGateway();
    fixture.failSignals();
    const replacement = createMockChildProcess();
    vi.mocked(spawn).mockReturnValueOnce(fixture.process).mockReturnValue(replacement);
    vi.mocked(gatewayManager.getGatewayInfo).mockRejectedValue(new Error('not ready'));
    vi.mocked(readFile).mockResolvedValue('migration error: incompatible database');

    const initializing = gateway.init();
    await vi.runAllTimersAsync();
    await initializing;

    expect(spawn).toHaveBeenCalledOnce();
    expect(gateway.canStopGateway('local-dev')).toBe(true);

    fixture.exitOnKill();
    await gateway.stopAndDrainGateway('local-dev');
    expect(fixture.process.kill).toHaveBeenCalledTimes(2);
    expect(replacement.kill).not.toHaveBeenCalled();
    expect(gateway.canStopGateway('local-dev')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('retains the retry guard through process cleanup and clears it after a failed retry', async () => {
    const firstProcess = createMockChildProcess();
    const retryProcess = createMockChildProcess();
    const nextProcess = createMockChildProcess();
    const recoveredProcess = createMockChildProcess();
    for (const proc of [firstProcess, retryProcess, nextProcess]) {
      Object.defineProperty(proc, 'exitCode', { value: 1, configurable: true });
    }
    vi.mocked(spawn)
      .mockReturnValueOnce(firstProcess)
      .mockReturnValueOnce(retryProcess)
      .mockReturnValueOnce(nextProcess)
      .mockReturnValueOnce(recoveredProcess);
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:17675')]);
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValueOnce({ status: 'healthy', version: '1.0.0' })
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValueOnce({ status: 'healthy', version: '1.0.0' });
    vi.mocked(readFile).mockResolvedValue('migration error: incompatible database');

    await gateway.init();

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(gateway.canStopGateway('local-dev')).toBe(false);

    await gateway.init();

    expect(spawn).toHaveBeenCalledTimes(4);
    expect(gateway.canStopGateway('local-dev')).toBe(true);
  });

  test('backs up database, notifies, and retries once when created gateway fails with migration error', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const failProc = createMockChildProcess();
    const retryProc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValueOnce(failProc).mockReturnValueOnce(retryProc);
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:17675')]);
    // First: startCreatedGateway health check (rejects → triggers spawn)
    // After: init's health loop finds gateway healthy so it returns early
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });

    // First spawn exits immediately (migration error in log file), read after gateway.toml
    Object.defineProperty(failProc, 'exitCode', { value: 1, configurable: true });
    vi.mocked(readFile)
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce(
        'migration error: migration 7 was previously applied but is missing in the resolved migrations',
      );

    // init() → startCreatedGateway detects migration error, backs up, notifies,
    // then retries once; the retry (retryProc) succeeds via getGatewayInfo
    await gateway.init();

    expect(spawn).toHaveBeenCalledTimes(2);
    const storageDirectory = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev');
    expect(rename).toHaveBeenCalledWith(
      join(storageDirectory, 'gateway.db'),
      join(storageDirectory, 'gateway.db.backup'),
    );
    expect(rename).toHaveBeenCalledWith(
      join(storageDirectory, 'gateway.db-wal'),
      join(storageDirectory, 'gateway.db-wal.backup'),
    );
    expect(rename).toHaveBeenCalledWith(
      join(storageDirectory, 'gateway.db-shm'),
      join(storageDirectory, 'gateway.db-shm.backup'),
    );
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'OpenShell Gateway database migration error',
        body: expect.stringContaining('local-dev'),
        type: 'warn',
        extensionId: 'core',
      }),
    );
    expect(notificationRegistry.addNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(join(storageDirectory, 'gateway.db.backup')),
      }),
    );
  });

  test('does not back up database on non-migration errors for created gateway', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const proc = createMockChildProcess();
    Object.defineProperty(proc, 'exitCode', { value: 1, configurable: true });
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(access).mockResolvedValue(undefined);
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('local-dev', 'http://127.0.0.1:17675')]);
    // First: startCreatedGateway health check (rejects → triggers spawn which fails)
    // After: init's health loop finds gateway healthy so it returns early
    vi.mocked(gatewayManager.health)
      .mockRejectedValueOnce(new Error('not ready'))
      .mockResolvedValue({ status: 'healthy', version: '1.0.0' });
    vi.mocked(readFile).mockResolvedValueOnce('some other error');

    // init() catches startCreatedGateway errors and warns instead of throwing
    await gateway.init();

    // rename should not have been called since the error is not a migration error
    expect(rename).not.toHaveBeenCalled();
  });
});

describe('registration-before-health failure path', () => {
  test('cleans up gateway and restores port when registerGateway succeeds but waitForReady times out', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));
    // health always fails so waitForReady times out
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('connection refused'));

    let caughtError: unknown;
    const startPromise = gateway.start({ port: 9999, bindAddress: '127.0.0.1' }).catch((err: unknown) => {
      caughtError = err;
    });

    while (!vi.mocked(proc.kill).mock.calls.length) {
      await vi.advanceTimersToNextTimerAsync();
    }

    proc.emit('exit', 1, undefined);
    await vi.advanceTimersToNextTimerAsync();
    await startPromise;

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toContain('Gateway did not become ready');
    // registerGateway was called (succeeds by default mock)
    expect(gatewayManager.addGateway).toHaveBeenCalled();
    // Process was stopped
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    vi.useRealTimers();
  });
});

describe('gateway config generation', () => {
  let proc: ReturnType<typeof createMockChildProcess>;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
  });

  test('generates certs by calling the gateway binary with generate-certs', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(mkdir).toHaveBeenCalledWith(GATEWAY_STORAGE_DIRECTORY, { recursive: true });
    expect(exec.exec).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      [
        'generate-certs',
        '--server-san',
        '127.0.0.1',
        '--server-san',
        'localhost',
        '--server-san',
        'host.openshell.internal',
        '--output-dir',
        GATEWAY_STORAGE_DIRECTORY,
      ],
      expect.objectContaining({ token: expect.objectContaining({ isCancellationRequested: false }) }),
    );
  });

  test('writes gateway config under the kaiden data directory', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(mkdir).toHaveBeenCalledWith(GATEWAY_STORAGE_DIRECTORY, { recursive: true });
    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.stringContaining('[openshell.drivers.podman]'),
      'utf-8',
    );
  });

  test('config defaults to the Podman driver', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1] as string;
    expect(writtenContent).toContain('[openshell.drivers.podman]');
    expect(writtenContent).toContain('compute_driver = "podman"');
    expect(writtenContent).not.toContain('[openshell.drivers.vm]');
    expect(writtenContent).not.toContain('[openshell.drivers.docker]');
  });

  test.each([
    { platformKind: 'darwin', driver: 'vm', otherDriver: 'podman' },
    { platformKind: 'linux', driver: 'vm', otherDriver: 'podman' },
    { platformKind: 'win32', driver: 'podman', otherDriver: 'vm' },
  ])('config defaults to the $driver driver on $platformKind', async ({ platformKind, driver, otherDriver }) => {
    vi.mocked(isMac).mockReturnValue(platformKind === 'darwin');
    vi.mocked(isLinux).mockReturnValue(platformKind === 'linux');
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.1.5'));

    await gateway.start();

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1];
    assert(typeof writtenContent === 'string');
    const config = parseToml(writtenContent);
    expect(config).toMatchObject({ openshell: { gateway: { compute_driver: driver } } });
    expect(writtenContent).toContain(`[openshell.drivers.${driver}]`);
    expect(writtenContent).not.toContain(`[openshell.drivers.${otherDriver}]`);
  });

  test('writes gateway.toml config with JWT paths', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.stringContaining('[openshell.gateway.gateway_jwt]'),
      'utf-8',
    );
    expect(writeFile).toHaveBeenCalledWith(GATEWAY_CONFIG_PATH, expect.stringContaining('signing_key_path'), 'utf-8');
    expect(writeFile).toHaveBeenCalledWith(GATEWAY_CONFIG_PATH, expect.stringContaining('public_key_path'), 'utf-8');
    expect(writeFile).toHaveBeenCalledWith(GATEWAY_CONFIG_PATH, expect.stringContaining('kid_path'), 'utf-8');
  });

  test('pins supervisor image to detected gateway version', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start({ driver: 'podman' });

    expect(exec.exec).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      ['--version'],
      expect.objectContaining({ token: expect.objectContaining({ isCancellationRequested: false }) }),
    );
    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.stringContaining('supervisor_image = "quay.io/ai-openshell/supervisor:0.0.69"'),
      'utf-8',
    );
  });

  test('passes --config flag to spawned gateway process', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--config', GATEWAY_CONFIG_PATH]),
      expect.objectContaining({ detached: false }),
    );
  });

  test('uses custom supervisorImage without version detection', async () => {
    await gateway.start({ driver: 'podman', supervisorImage: 'my-registry.io/supervisor:custom' });

    expect(exec.exec).not.toHaveBeenCalledWith(GATEWAY_BINARY, ['--version'], expect.anything());
    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.stringContaining('supervisor_image = "my-registry.io/supervisor:custom"'),
      'utf-8',
    );
  });

  test('still generates config when version detection fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(exec.exec).mockRejectedValueOnce(new Error('command not found'));

    await gateway.start({ driver: 'podman' });

    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.not.stringContaining('supervisor_image'),
      'utf-8',
    );
    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      expect.arrayContaining(['--config', GATEWAY_CONFIG_PATH]),
      expect.objectContaining({ detached: false }),
    );
  });

  test('still generates config when version output is unparseable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('unknown-format'));

    await gateway.start({ driver: 'podman' });

    expect(writeFile).toHaveBeenCalledWith(
      GATEWAY_CONFIG_PATH,
      expect.not.stringContaining('supervisor_image'),
      'utf-8',
    );
  });

  test('starts without --config when writeFile fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('permission denied'));

    await gateway.start();

    expect(spawn).toHaveBeenCalledWith(
      GATEWAY_BINARY,
      ['--port', '29670', '--bind-address', '127.0.0.1', '--disable-tls', '--db-url', GATEWAY_DB_URL],
      expect.objectContaining({ detached: false }),
    );
  });

  test.each(['podman', 'docker'] as const)('honors an explicit %s driver and enables bind mounts', async driver => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));
    await gateway.start({ driver });

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1] as string;
    expect(writtenContent).toContain('enable_bind_mounts = true');
    expect(writtenContent).toContain('allow_driver_config = true');
    expect(writtenContent).toContain('resource_admission = { enabled = false }');
    expect(writtenContent).toContain(`compute_driver = "${driver}"`);
  });

  test('honors an explicit VM driver, enables bind mounts and omits container settings even when the active driver is Podman', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.116'));
    vi.mocked(gatewayManager.getGatewayInfo).mockResolvedValue({
      status: 'healthy',
      compute_drivers: [{ capabilities: { driver_name: 'podman' }, name: 'podman' }],
    });

    await gateway.start({ driver: 'vm' });

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1] as string;
    expect(writtenContent).toContain('compute_driver = "vm"');
    expect(writtenContent).toContain('[openshell.drivers.vm]');
    expect(writtenContent).not.toContain('supervisor_image');
    expect(parseToml(writtenContent)).toMatchObject({
      openshell: {
        drivers: {
          vm: { enable_bind_mounts: true, allow_driver_config: true, resource_admission: { enabled: false } },
        },
      },
    });
  });

  // process.geteuid() and process.getegid() don't exist on Windows, so they can't be stubbed there.
  test.skipIf(process.platform === 'win32').each([
    {
      platform: 'Linux',
      linux: true,
      uid: 1234,
      gid: 1235,
      driver: 'vm',
      expected: { sandbox_uid: 1234, sandbox_gid: 1235 },
    },
    {
      platform: 'Linux with primary group 0',
      linux: true,
      uid: 1234,
      gid: 0,
      driver: 'vm',
      expected: { sandbox_uid: 1234, sandbox_gid: 0 },
    },
    { platform: 'Linux as root', linux: true, uid: 0, gid: 0, driver: 'vm', expected: undefined },
    { platform: 'macOS', linux: false, uid: 501, gid: 20, driver: 'vm', expected: undefined },
    { platform: 'Linux', linux: true, uid: 1234, gid: 1235, driver: 'podman', expected: undefined },
  ] as const)(
    'runs $driver sandboxes as the gateway user on $platform: $expected',
    async ({ linux, uid, gid, driver, expected }) => {
      vi.mocked(isLinux).mockReturnValue(linux);
      vi.spyOn(process, 'geteuid').mockReturnValue(uid);
      vi.spyOn(process, 'getegid').mockReturnValue(gid);
      vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.1.5'));

      await gateway.start({ driver });

      const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1];
      assert(typeof writtenContent === 'string');
      if (expected) {
        expect(parseToml(writtenContent)).toMatchObject({ openshell: { drivers: { vm: expected } } });
      } else {
        expect(writtenContent).not.toContain('sandbox_uid');
        expect(writtenContent).not.toContain('sandbox_gid');
      }
    },
  );

  test.each([
    KAIDEN_DATA_DIRECTORY,
    // Joined with the runner's path separator, so this only checks that backslashes
    // land verbatim in the TOML literal string, not Windows path handling.
    'C:\\Users\\user\\AppData\\Local\\kaiden',
  ])('sets a short VM driver state_dir under data directory %s', async dataDirectory => {
    vi.mocked(directories.getDataDirectory).mockReturnValue(dataDirectory);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.116'));

    await gateway.start({ driver: 'vm' });

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1];
    assert(typeof writtenContent === 'string');
    expect(parseToml(writtenContent)).toMatchObject({
      openshell: { drivers: { vm: { state_dir: join(dataDirectory, 'state', 'kaiden-l-dff66a28') } } },
    });
  });

  test.each(['podman', 'docker'] as const)('does not set a state_dir for the %s driver', async driver => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start({ driver });

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1];
    assert(typeof writtenContent === 'string');
    expect(writtenContent).not.toContain('state_dir');
  });

  test('defaults to Podman when no gateway is available', async () => {
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));
    vi.mocked(gatewayManager.getGatewayInfo).mockRejectedValue(new Error('No gateway configured'));

    await gateway.start();

    const writtenContent = vi.mocked(writeFile).mock.calls[0]?.[1] as string;
    expect(writtenContent).toContain('[openshell.drivers.podman]');
    expect(writtenContent).toContain('enable_bind_mounts = true');
    expect(writtenContent).toContain('compute_driver = "podman"');
    expect(gatewayManager.getGatewayInfo).not.toHaveBeenCalled();
  });
});

describe('getDefaultLocalGatewayDriver', () => {
  test.each([
    { platformKind: 'darwin', driver: 'vm' },
    { platformKind: 'linux', driver: 'vm' },
    { platformKind: 'win32', driver: 'podman' },
  ])('returns the $driver driver on $platformKind', ({ platformKind, driver }) => {
    vi.mocked(isMac).mockReturnValue(platformKind === 'darwin');
    vi.mocked(isLinux).mockReturnValue(platformKind === 'linux');

    expect(gateway.getDefaultLocalGatewayDriver()).toBe(driver);
  });
});

describe('gateway.pid persistence', () => {
  test('writes gateway.pid after spawning a created gateway', async () => {
    const proc = createMockChildProcess();
    Object.defineProperty(proc, 'pid', { value: 12345 });
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.createLocalGateway({
      name: 'local-dev',
      bindAddress: '127.0.0.1',
      port: 17675,
      driver: 'podman',
    });

    const storageDirectory = join(KAIDEN_DATA_DIRECTORY, 'openshell-gateways', 'local-dev');
    expect(writeFile).toHaveBeenCalledWith(join(storageDirectory, 'gateway.pid'), '12345', 'utf-8');
  });

  test('writes gateway.pid after starting the default gateway', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    Object.defineProperty(proc, 'pid', { value: 54321 });
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(writeFile).toHaveBeenCalledWith(join(GATEWAY_STORAGE_DIRECTORY, 'gateway.pid'), '54321', 'utf-8');
  });

  test('does not write gateway.pid when spawn provides no pid', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();

    expect(writeFile).not.toHaveBeenCalledWith(
      join(GATEWAY_STORAGE_DIRECTORY, 'gateway.pid'),
      expect.any(String),
      'utf-8',
    );
  });

  test('removes gateway.pid on process exit', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    Object.defineProperty(proc, 'pid', { value: 12345 });
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();
    proc.emit('exit', 0, undefined);
    // Flush microtask queue — unlink is chained after the PID write promise
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(unlink).toHaveBeenCalledWith(join(GATEWAY_STORAGE_DIRECTORY, 'gateway.pid'));
  });

  test('retains gateway.pid after a signalling error until the process exits', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const proc = createMockChildProcess();
    Object.defineProperty(proc, 'pid', { value: 12345 });
    vi.mocked(spawn).mockReturnValue(proc);
    vi.mocked(exec.exec).mockResolvedValue(mockExecResult('openshell-gateway 0.0.69'));

    await gateway.start();
    proc.emit('error', new Error('kill EPERM'));
    expect(gateway.isRunning()).toBe(true);
    expect(unlink).not.toHaveBeenCalled();
    proc.emit('exit', 0);
    // Flush microtask queue — unlink is chained after the PID write promise
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(unlink).toHaveBeenCalledWith(join(GATEWAY_STORAGE_DIRECTORY, 'gateway.pid'));
  });

  test('removes gateway.pid on a spawn error without a pid', async () => {
    await gateway.start();
    fixture.process.emit('error', new Error('spawn ENOENT'));
    expect(gateway.isRunning()).toBe(false);
    await vi.waitFor(() => expect(unlink).toHaveBeenCalledWith(join(GATEWAY_STORAGE_DIRECTORY, 'gateway.pid')));
  });

  test('getGatewayPid returns pid for alive process', async () => {
    vi.mocked(readFile).mockResolvedValue('12345');
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

    const pid = await gateway.getGatewayPid({
      canStop: false,
      canStart: false,
      name: 'local-dev',
      endpoint: 'http://127.0.0.1:17675',
    });

    expect(pid).toBe(12345);
    killSpy.mockRestore();
  });

  test('getGatewayPid returns undefined for dead process', async () => {
    vi.mocked(readFile).mockResolvedValue('99999');
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      const err = new Error('ESRCH') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });

    const pid = await gateway.getGatewayPid({
      canStop: false,
      canStart: false,
      name: 'local-dev',
      endpoint: 'http://127.0.0.1:17675',
    });

    expect(pid).toBeUndefined();
    killSpy.mockRestore();
  });

  test('getGatewayPid returns undefined when no pid file exists', async () => {
    vi.mocked(readFile).mockRejectedValue(fileNotFound());

    const pid = await gateway.getGatewayPid({
      canStop: false,
      canStart: false,
      name: 'local-dev',
      endpoint: 'http://127.0.0.1:17675',
    });

    expect(pid).toBeUndefined();
  });

  test('getGatewayPid rejects when the pid file cannot be read', async () => {
    vi.mocked(readFile).mockRejectedValue(new Error('EACCES: permission denied'));

    await expect(
      gateway.getGatewayPid({
        canStop: false,
        canStart: false,
        name: 'local-dev',
        endpoint: 'http://127.0.0.1:17675',
      }),
    ).rejects.toThrow('Failed to read the PID file of gateway "local-dev": EACCES: permission denied');
  });
});

describe.each([
  {
    kind: 'default',
    name: 'kaiden-local',
    configCalls: 2,
    removed: 0,
    start: (): Promise<void> => gateway.start(),
    stop: (): Promise<void> => gateway.stop(),
  },
  {
    kind: 'named',
    name: 'local-dev',
    configCalls: 1,
    removed: 1,
    start: (): Promise<void> =>
      gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 }),
    stop: (): Promise<void> => gateway.stopAndDrainGateway('local-dev'),
  },
  {
    kind: 'default managed',
    name: 'kaiden-local',
    configCalls: 2,
    removed: 0,
    start: (): Promise<void> => gateway.start(),
    stop: (): Promise<void> => gateway.stopManagedGateway('kaiden-local'),
  },
  {
    kind: 'named managed',
    name: 'local-dev',
    configCalls: 1,
    removed: 1,
    start: (): Promise<void> =>
      gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 }),
    stop: (): Promise<void> => gateway.stopManagedGateway('local-dev'),
  },
])('$kind gateway startup cancellation', ({ name, configCalls, removed, start, stop }) => {
  beforeEach(() => {
    fixture.exitOnKill();
  });

  test.each([
    { listenerTiming: 'before Stop', stopFirst: false, succeeds: false },
    { listenerTiming: 'after Stop', stopFirst: true, succeeds: false },
    { listenerTiming: 'before Stop', stopFirst: false, succeeds: true },
  ])('cancels certificate generation with listener $listenerTiming and succeeds=$succeeds', async ({
    stopFirst,
    succeeds,
  }) => {
    const pending = Promise.withResolvers<RunResult>();
    let token: CancellationToken | undefined;
    vi.mocked(exec.exec).mockImplementation((_binary, args, options) => {
      if (args?.[0] !== 'generate-certs') {
        return Promise.resolve(mockExecResult('openshell-gateway 0.0.69'));
      }
      token = options?.token;
      return pending.promise;
    });
    const starting = expect(start()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => assert(token));
    assert(token);
    const stopping = stopFirst ? stop() : undefined;
    const subscription = token.onCancellationRequested(() => {
      if (succeeds) {
        pending.resolve(mockExecResult(''));
      } else {
        pending.reject(new Error('Execution cancelled'));
      }
    });
    try {
      await (stopping ?? stop());
      await starting;
      expect(token.isCancellationRequested).toBe(true);
      expect(exec.exec).toHaveBeenCalledTimes(configCalls);
      expect(writeFile).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(gatewayManager.addGateway).not.toHaveBeenCalled();
      expect(gateway.canStopGateway(name)).toBe(false);
    } finally {
      subscription.dispose();
    }
  });

  test('cancels a pending readiness request', async () => {
    const pending = Promise.withResolvers<never>();
    const check = removed === 0 ? gatewayManager.health : gatewayManager.getGatewayInfo;
    vi.mocked(check).mockReturnValueOnce(pending.promise);
    const rejected = expect(start()).rejects.toThrow('startup cancelled by Stop');
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    fixture.process._stderr.emit('data', Buffer.from('migration error'));
    await stop();
    await rejected;
    expect(fixture.process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(gatewayManager.removeGateway).toHaveBeenCalledTimes(removed);
    expect(spawn).toHaveBeenCalledOnce();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(gateway.canStopGateway(name)).toBe(false);
    // A late rejection cannot restart the cancelled attempt.
    pending.reject(new Error('late readiness failure'));
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());
    await start();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  test.each([
    {
      timer: 'fake',
      setup: (): Promise<void> => {
        vi.useFakeTimers();
        return Promise.resolve();
      },
    },
    {
      timer: 'real',
      setup: async (): Promise<void> => {
        const timers = await vi.importActual<typeof Timers>('node:timers/promises');
        vi.mocked(delay).mockImplementation(timers.setTimeout);
      },
    },
  ])('cancels the $timer readiness interval when stopped', async ({ setup }) => {
    await setup();
    const check = removed === 0 ? gatewayManager.health : gatewayManager.getGatewayInfo;
    vi.mocked(check).mockRejectedValue(new Error('not ready'));
    const rejected = expect(start()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(delay).toHaveBeenCalledOnce());
    const interval = vi.mocked(delay).mock.results[0]?.value;
    assert(interval);
    const cancelled = expect(interval).rejects.toMatchObject({ name: 'AbortError' });

    await stop();
    await Promise.all([rejected, cancelled]);

    expect(check).toHaveBeenCalledOnce();
    expect(gateway.canStopGateway(name)).toBe(false);
    if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
  });
});

describe('explicit stop cancels startup recovery', () => {
  beforeEach(() => {
    fixture.exitOnKill();
  });

  test('cancels pending auto-start config without reporting a failure', async () => {
    const writing = Promise.withResolvers<void>();
    vi.mocked(writeFile).mockReturnValueOnce(writing.promise);
    vi.mocked(gatewayManager.health).mockRejectedValue(new Error('not ready'));
    const events: string[] = [];
    const failed = gateway.onDidGatewayInitFailed(() => events.push('failed'));
    const started = gateway.onDidGatewayStart(() => events.push('started'));
    try {
      const starting = gateway.init();
      await vi.waitFor(() => expect(writeFile).toHaveBeenCalled());
      const stopping = gateway.stop();
      writing.resolve();
      await Promise.all([starting, stopping]);
      expect(events).toEqual([]);
      expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      failed.dispose();
      started.dispose();
    }
  });

  test('settles cancelled startup even when shutdown fails and health is pending', async () => {
    const health = Promise.withResolvers<{ status: string; version: string }>();
    vi.mocked(gatewayManager.health).mockReturnValue(health.promise);
    fixture.failSignals();
    const starting = gateway.start();
    const rejected = expect(starting).rejects.toThrow('startup cancelled by Stop');
    await vi.waitFor(() => expect(gatewayManager.health).toHaveBeenCalled());

    await expect(gateway.stop()).rejects.toThrow('kill ENOSYS');
    await rejected;
    expect(fixture.process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(gateway.isRunning()).toBe(true);
    health.resolve({ status: 'healthy', version: '1.0.0' });
  });

  test('cancels named recovery while reading the gateway log', async () => {
    Object.defineProperty(fixture.process, 'exitCode', { value: 1, configurable: true });
    fixture.discoverNamedGateway();
    const pending = Promise.withResolvers<string>();
    // gateway.toml is read before the gateway is spawned, then the gateway log after it exits.
    // Its key is already set, so pinning it doesn't rename a copy over it.
    vi.mocked(readFile)
      .mockResolvedValueOnce('[openshell.gateway.credential_storage]\nkey_encryption_key_env = "KEK"\n')
      .mockReturnValueOnce(pending.promise);
    const starting = gateway.init();
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    const stopping = gateway.stopAndDrainGateway('local-dev');
    pending.resolve('migration error');
    await Promise.all([starting, stopping]);
    expect(spawn).toHaveBeenCalledOnce();
    expect(rename).not.toHaveBeenCalled();
    expect(notificationRegistry.addNotification).not.toHaveBeenCalled();
  });
});

describe('gateway lifecycle events', () => {
  beforeEach(() => {
    fixture.exitOnKill();
  });

  test('fires will-start before spawning and did-stop after the process exited', async () => {
    const order: string[] = [];
    vi.mocked(openShellRegistry.fireWillStartGateway).mockImplementation(async () => {
      order.push('will-start');
    });
    vi.mocked(spawn).mockImplementation(() => {
      order.push('spawn');
      return fixture.process;
    });
    vi.mocked(fixture.process.kill).mockImplementation(() => {
      order.push('kill');
      fixture.process.emit('exit', undefined, 'SIGTERM');
      return true;
    });
    vi.mocked(openShellRegistry.fireDidStopGateway).mockImplementation(() => {
      order.push('did-stop');
    });

    await gateway.start();
    await gateway.stop();

    expect(order).toEqual(['will-start', 'spawn', 'kill', 'did-stop']);
    expect(openShellRegistry.fireWillStartGateway).toHaveBeenCalledWith('kaiden-local', expect.anything());
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('fires the events again on restart', async () => {
    await gateway.start();
    await gateway.stop();
    await gateway.start();
    await gateway.stop();

    expect(openShellRegistry.fireWillStartGateway).toHaveBeenCalledTimes(2);
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledTimes(2);
  });

  test('a rejected will-start prevents the spawn and fires did-stop', async () => {
    vi.mocked(openShellRegistry.fireWillStartGateway).mockRejectedValue(new Error('service failed'));

    await expect(gateway.start()).rejects.toThrow('service failed');

    expect(spawn).not.toHaveBeenCalled();
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('a rejected will-start cancels the token', async () => {
    vi.mocked(openShellRegistry.fireWillStartGateway).mockRejectedValue(new Error('service failed'));

    await expect(gateway.start()).rejects.toThrow('service failed');

    const token = vi.mocked(openShellRegistry.fireWillStartGateway).mock.calls[0]?.[1];
    assert(token);
    expect(token.isCancellationRequested).toBe(true);
  });

  test('Stop during will-start cancels the token and the start', async () => {
    const pending = Promise.withResolvers<void>();
    vi.mocked(openShellRegistry.fireWillStartGateway).mockReturnValue(pending.promise);
    const starting = gateway.start();
    const rejected = expect(starting).rejects.toThrow('startup cancelled by Stop');
    await vi.waitFor(() => expect(openShellRegistry.fireWillStartGateway).toHaveBeenCalled());
    const token = vi.mocked(openShellRegistry.fireWillStartGateway).mock.calls[0]?.[1];
    assert(token);

    await gateway.stop();
    await rejected;
    pending.resolve();

    expect(token.isCancellationRequested).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('Stop from a will-start listener cancels the start', async () => {
    let stopping: Promise<void> | undefined;
    vi.mocked(openShellRegistry.fireWillStartGateway).mockImplementation(async () => {
      stopping = gateway.stop();
    });

    await expect(gateway.start()).rejects.toThrow('startup cancelled by Stop');
    await stopping;

    expect(spawn).not.toHaveBeenCalled();
  });

  test('Stop while waiting for readiness cancels the will-start token', async () => {
    const health = Promise.withResolvers<{ status: string; version: string }>();
    vi.mocked(gatewayManager.health).mockReturnValue(health.promise);
    const starting = gateway.start();
    const rejected = expect(starting).rejects.toThrow('startup cancelled by Stop');
    await vi.waitFor(() => expect(gatewayManager.health).toHaveBeenCalled());
    const token = vi.mocked(openShellRegistry.fireWillStartGateway).mock.calls[0]?.[1];
    assert(token);
    expect(token.isCancellationRequested).toBe(false);

    await gateway.stop();
    await rejected;
    health.resolve({ status: 'healthy', version: '1.0.0' });

    expect(token.isCancellationRequested).toBe(true);
  });

  test('a start failing after the spawn fires did-stop once the process stopped', async () => {
    vi.mocked(gatewayManager.addGateway).mockRejectedValue(new Error('registration failed'));

    await expect(gateway.start()).rejects.toThrow('registration failed');

    expect(spawn).toHaveBeenCalledOnce();
    expect(fixture.process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('a start failing with a process that would not stop defers did-stop to the next Stop', async () => {
    vi.mocked(gatewayManager.addGateway).mockRejectedValue(new Error('registration failed'));
    fixture.failSignals();

    await expect(gateway.start()).rejects.toThrow('registration failed');

    expect(gateway.isRunning()).toBe(true);
    expect(openShellRegistry.fireDidStopGateway).not.toHaveBeenCalled();

    fixture.exitOnKill();
    await gateway.stop();

    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('a will-start that never settles fails the start after the timeout', async () => {
    vi.useFakeTimers();
    const timeoutMs = TestOpenshellGateway.willStartTimeoutMs;
    vi.mocked(openShellRegistry.fireWillStartGateway).mockReturnValue(new Promise(() => {}));
    const starting = gateway.start();
    const rejected = expect(starting).rejects.toThrow(
      `Extensions did not prepare gateway "kaiden-local" within ${timeoutMs / 1000}s`,
    );
    await vi.advanceTimersByTimeAsync(0);
    const token = vi.mocked(openShellRegistry.fireWillStartGateway).mock.calls[0]?.[1];
    assert(token);

    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(token.isCancellationRequested).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;

    expect(token.isCancellationRequested).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test.each([
    {
      reason: 'a duplicate name',
      gateways: [listed('local-dev', 'http://127.0.0.1:18000')],
      error: 'already registered',
    },
    {
      reason: 'a taken port',
      gateways: [listed('other', 'http://127.0.0.1:17675')],
      error: 'Port 17675 is already assigned',
    },
  ])('creating a gateway with $reason fires no lifecycle event', async ({ gateways, error }) => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue(gateways);

    await expect(
      gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 }),
    ).rejects.toThrow(error);

    expect(openShellRegistry.fireWillStartGateway).not.toHaveBeenCalled();
    expect(openShellRegistry.fireDidStopGateway).not.toHaveBeenCalled();
  });

  test('a process that exited on its own is reported as stopped before the next start', async () => {
    await gateway.start();
    fixture.process.emit('exit', 1, undefined);
    vi.mocked(spawn).mockReturnValue(createMockChildProcess());

    await gateway.start();

    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
    expect(openShellRegistry.fireWillStartGateway).toHaveBeenCalledTimes(2);
  });

  test('fires the events for a created gateway with its name', async () => {
    await gateway.createLocalGateway({ name: 'local-dev', bindAddress: '127.0.0.1', port: 17675 });
    await gateway.stopManagedGateway('local-dev');

    expect(openShellRegistry.fireWillStartGateway).toHaveBeenCalledWith('local-dev', expect.anything());
    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
  });

  test('shutdown fires did-stop for a started gateway', async () => {
    await gateway.start();

    await gateway.asyncDispose();

    expect(openShellRegistry.fireDidStopGateway).toHaveBeenCalledExactlyOnceWith('kaiden-local');
  });

  test('a gateway adopted at init fires no event', async () => {
    vi.mocked(gatewayManager.listGateways).mockResolvedValue([listed('kaiden-local', 'http://127.0.0.1:29670')]);

    await gateway.init();
    await gateway.stop();

    expect(openShellRegistry.fireWillStartGateway).not.toHaveBeenCalled();
    expect(openShellRegistry.fireDidStopGateway).not.toHaveBeenCalled();
  });
});
