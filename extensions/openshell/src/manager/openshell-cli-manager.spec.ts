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
 **********************************************************************/

import type { PathLike } from 'node:fs';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { OpenShellGatewayWillStartEvent } from '@openkaiden/api';
import { cli, configuration, env, openshell, process as extensionProcess } from '@openkaiden/api';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';

import { ensureHypervisorEntitlement } from '/@/openshell-entitlements';

import { OpenshellCliManager } from './openshell-cli-manager';

vi.mock(import('node:fs'));
vi.mock(import('node:fs/promises'));
vi.mock(import('@openkaiden/api'));
vi.mock(import('/@/openshell-entitlements'));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const STORAGE_PATH = '/fake/storage';
const EXTENSION_URI = '/fake/extension';

function createManager(): OpenshellCliManager {
  const manager = new OpenshellCliManager();
  Object.defineProperty(manager, 'extensionContext', {
    value: {
      extensionUri: { fsPath: EXTENSION_URI },
      storagePath: STORAGE_PATH,
      subscriptions: [],
    },
    writable: false,
  });
  return manager;
}

beforeEach(() => {
  vi.resetAllMocks();

  vi.mocked(readFileSync).mockReturnValue(
    JSON.stringify({ openshellVersion: '0.1.0', openshellImageBuilderVersion: '0.1.0', mxcVersion: '0.8.0' }),
  );

  vi.mocked(configuration.getConfiguration).mockReturnValue({
    get: vi.fn().mockReturnValue(undefined),
    has: vi.fn(),
    update: vi.fn(),
  } as never);

  vi.mocked(cli.createCliTool).mockReturnValue({
    registerInstaller: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    updateVersion: vi.fn(),
    dispose: vi.fn(),
  } as never);

  // default: no binary exists anywhere
  vi.mocked(existsSync).mockReturnValue(false);
});

describe('OpenshellCliManager', () => {
  test('registers gateway CLI tool even when binary is not found', async () => {
    vi.mocked(existsSync).mockReturnValue(false);

    const manager = createManager();
    await manager.init();

    const createCalls = vi.mocked(cli.createCliTool).mock.calls;
    const registeredNames = createCalls.map(call => call[0].name);

    expect(registeredNames).toContain('openshell');
    expect(registeredNames).toContain('openshell-image-builder');
    expect(registeredNames).toContain('openshell-gateway');

    const gwCall = createCalls.find(call => call[0].name === 'openshell-gateway');
    assert(gwCall);
    expect(gwCall[0].installationSource).toBe('extension');
    expect(gwCall[0].path).toBeUndefined();
    expect(gwCall[0].version).toBeUndefined();
  });

  describe('driver configuration', () => {
    const files = ['openshell-sandbox', 'vm-kernel', 'openshell-supervisor'];
    const bin = join(STORAGE_PATH, 'bin');
    const system = join('/usr', 'local', 'bin');
    const configDirectory = join(STORAGE_PATH, 'gateway.d');

    async function initWithGateway(directory: string, present: string[]): Promise<void> {
      const gatewayPath = join(directory, 'openshell-gateway');
      const existing = present.map(file => join(directory, file));
      vi.mocked(existsSync).mockImplementation(p => String(p) === gatewayPath);
      vi.mocked(access).mockImplementation(async p => {
        if (!existing.includes(String(p))) throw new Error(`ENOENT: ${p}`);
      });
      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd, args) => {
        if (cmd === gatewayPath || cmd === 'openshell-gateway') {
          return { stdout: 'openshell-gateway 0.1.15', stderr: '', command: cmd };
        }
        if (args?.[0] === 'openshell-gateway') return { stdout: gatewayPath, stderr: '', command: cmd };
        throw new Error(`unexpected exec: ${cmd}`);
      });
      await createManager().init();
    }

    async function startGateway(): Promise<Record<string, string>> {
      const listener = vi.mocked(openshell.onWillStartGateway).mock.calls[0]?.[0];
      assert(listener);
      const waitUntil = vi.fn<OpenShellGatewayWillStartEvent['waitUntil']>();
      const event: OpenShellGatewayWillStartEvent = {
        id: 'kaiden-local',
        token: { isCancellationRequested: false, onCancellationRequested: vi.fn() },
        env: {},
        waitUntil,
      };
      listener(event);
      await waitUntil.mock.calls[0]?.[0];
      return event.env;
    }

    test('listens before registering the gateway, which can start it', async () => {
      await initWithGateway(bin, files);

      const gatewayCall = vi.mocked(cli.createCliTool).mock.calls.findIndex(([o]) => o.name === 'openshell-gateway');
      expect(vi.mocked(openshell.onWillStartGateway).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(cli.createCliTool).mock.invocationCallOrder[gatewayCall] ?? 0,
      );
    });

    test('gives the installed files to the drivers', async () => {
      await initWithGateway(bin, files);

      expect(await startGateway()).toEqual({
        OPENSHELL_GATEWAY_CONFIG_DIR: configDirectory,
        OPENSHELL_VM_SUPERVISOR_BIN: join(bin, 'openshell-supervisor'),
      });
      expect(mkdir).toHaveBeenCalledWith(configDirectory, { recursive: true });
      const sandbox = `sandbox_runtime_path = ${JSON.stringify(join(bin, 'openshell-sandbox'))}`;
      expect(writeFile).toHaveBeenCalledExactlyOnceWith(
        join(configDirectory, 'drivers.toml'),
        [
          '[openshell]\nversion = 2\n',
          `[openshell.drivers.vm]\n${sandbox}\nkernel_path = ${JSON.stringify(join(bin, 'vm-kernel'))}\n`,
          `[openshell.drivers.podman]\n${sandbox}\n`,
          `[openshell.drivers.docker]\n${sandbox}\n`,
        ].join('\n'),
        'utf-8',
      );
    });

    test('configures the drivers at the next start after an update that adds their files', async () => {
      await initWithGateway(bin, []);
      expect(await startGateway()).toEqual({});

      vi.mocked(access).mockResolvedValue();

      expect(await startGateway()).toHaveProperty('OPENSHELL_GATEWAY_CONFIG_DIR', configDirectory);
    });

    test('fails the start when the configuration cannot be written', async () => {
      vi.mocked(writeFile).mockRejectedValue(new Error('disk full'));
      await initWithGateway(bin, files);

      await expect(startGateway()).rejects.toThrow('disk full');
    });

    test('configures nothing when the gateway is installed on the system', async () => {
      await initWithGateway(system, files);

      expect(await startGateway()).toEqual({});
      expect(writeFile).not.toHaveBeenCalled();
    });

    test.each(files)('configures nothing and warns when %s is missing', async missing => {
      const warn = vi.spyOn(console, 'warn').mockReturnValue();
      await initWithGateway(
        bin,
        files.filter(file => file !== missing),
      );

      expect(await startGateway()).toEqual({});
      expect(writeFile).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(bin), expect.any(Error));
    });
  });

  describe('binary discovery priority', () => {
    test.each([
      { platform: 'darwin', production: false, driverExists: true, expected: true },
      { platform: 'darwin', production: false, driverExists: false, expected: false },
      { platform: 'darwin', production: true, driverExists: true, expected: false },
      { platform: 'linux', production: false, driverExists: true, expected: false },
    ])('checks the development VM driver entitlement: %j', async ({ platform, production, driverExists, expected }) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
      vi.stubEnv('PROD', production);
      const directory = production
        ? join('/resources', 'openshell')
        : join(EXTENSION_URI, 'assets', `${platform}-${process.arch}`);
      const bundledPath = join(directory, 'openshell');
      const driverPath = join(directory, 'openshell-driver-vm');
      const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });
      vi.mocked(existsSync).mockImplementation(
        p => String(p) === bundledPath || (driverExists && String(p) === driverPath),
      );
      vi.mocked(extensionProcess.exec).mockImplementation(async cmd => {
        if (cmd === bundledPath) return { stdout: 'openshell 0.2.0', stderr: '', command: cmd };
        throw new Error(`unexpected exec: ${cmd}`);
      });

      try {
        await createManager().init();
        if (expected) {
          expect(ensureHypervisorEntitlement).toHaveBeenCalledExactlyOnceWith(driverPath);
        } else {
          expect(ensureHypervisorEntitlement).not.toHaveBeenCalled();
        }
      } finally {
        if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
        else Reflect.deleteProperty(process, 'resourcesPath');
      }
    });

    test('prefers bundled resource over system PATH', async () => {
      const platformArch = `${process.platform}-${process.arch}`;
      const bundledPath = join(EXTENSION_URI, 'assets', platformArch, 'openshell');

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === bundledPath;
      });

      // bundled binary returns a version
      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === bundledPath) {
          return { stdout: 'openshell 0.2.0', stderr: '', command: cmd };
        }
        // system PATH binary would also work — but should not be reached
        if (cmd === 'openshell') {
          return { stdout: 'openshell 0.0.1', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe(bundledPath);
      // system PATH lookup (bare `openshell`) must NOT have been called
      expect(extensionProcess.exec).not.toHaveBeenCalledWith('openshell', expect.anything());
      // only the bundled binary should have been version-checked
      expect(extensionProcess.exec).toHaveBeenCalledWith(bundledPath, ['--version']);
    });

    test('falls back to system PATH when no bundled resource exists', async () => {
      // no binary exists on disk
      vi.mocked(existsSync).mockReturnValue(false);

      // system PATH binary responds
      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string, args?: string[]) => {
        if (cmd === 'openshell' && args?.[0] === '--version') {
          return { stdout: 'openshell 0.0.1', stderr: '', command: cmd };
        }
        if (cmd === 'which') {
          return { stdout: '/usr/local/bin/openshell\n', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe('/usr/local/bin/openshell');
    });

    test('prefers extension storage over bundled resource when resolution is storage,bundled,system', async () => {
      const storageBinPath = join(STORAGE_PATH, 'bin', 'openshell');
      const platformArch = `${process.platform}-${process.arch}`;
      const bundledPath = join(EXTENSION_URI, 'assets', platformArch, 'openshell');

      vi.mocked(configuration.getConfiguration).mockReturnValue({
        get: vi.fn().mockImplementation((key: string) => {
          if (key === 'binary.resolution') return 'storage,bundled,system';
          return undefined;
        }),
        has: vi.fn(),
        update: vi.fn(),
      } as never);

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        const s = String(p);
        return s === storageBinPath || s === bundledPath;
      });

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === storageBinPath) {
          return { stdout: 'openshell 0.3.0', stderr: '', command: cmd };
        }
        if (cmd === bundledPath) {
          return { stdout: 'openshell 0.2.0', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe(storageBinPath);
      // bundled binary should not have been checked
      expect(extensionProcess.exec).not.toHaveBeenCalledWith(bundledPath, expect.anything());
    });

    test('prefers system PATH over bundled resource when resolution is system,bundled,storage', async () => {
      const platformArch = `${process.platform}-${process.arch}`;
      const bundledPath = join(EXTENSION_URI, 'assets', platformArch, 'openshell');

      vi.mocked(configuration.getConfiguration).mockReturnValue({
        get: vi.fn().mockImplementation((key: string) => {
          if (key === 'binary.resolution') return 'system,bundled,storage';
          return undefined;
        }),
        has: vi.fn(),
        update: vi.fn(),
      } as never);

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === bundledPath;
      });

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string, args?: string[]) => {
        if (cmd === 'openshell' && args?.[0] === '--version') {
          return { stdout: 'openshell 0.0.1', stderr: '', command: cmd };
        }
        if (cmd === 'which') {
          return { stdout: '/usr/local/bin/openshell\n', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe('/usr/local/bin/openshell');
      // bundled binary should NOT have been version-checked because system PATH was found first
      expect(extensionProcess.exec).not.toHaveBeenCalledWith(bundledPath, expect.anything());
    });

    test('uses process.resourcesPath with original subdir in production mode', async () => {
      vi.stubEnv('PROD', true);
      const bundledPath = join('/resources', 'openshell', 'openshell');

      Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === bundledPath;
      });

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === bundledPath) {
          return { stdout: 'openshell 0.2.0', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe(bundledPath);

      Object.defineProperty(process, 'resourcesPath', { value: undefined, configurable: true });
      vi.unstubAllEnvs();
    });

    test('uses assets folder with platform-arch subdir in development mode', async () => {
      const platformArch = `${process.platform}-${process.arch}`;
      const bundledPath = join(EXTENSION_URI, 'assets', platformArch, 'openshell');

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === bundledPath;
      });

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === bundledPath) {
          return { stdout: 'openshell 0.2.0', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe(bundledPath);
      expect(extensionProcess.exec).toHaveBeenCalledWith(bundledPath, ['--version']);
    });

    test('uses assets/image-builder subdir for image builder in development mode', async () => {
      const platformArch = `${process.platform}-${process.arch}`;
      const ibBundledPath = join(EXTENSION_URI, 'assets', 'image-builder', platformArch, 'openshell-build-image');

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === ibBundledPath;
      });

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === ibBundledPath) {
          return { stdout: 'openshell-build-image 0.15.0', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(extensionProcess.exec).toHaveBeenCalledWith(ibBundledPath, ['--version']);

      const createCalls = vi.mocked(cli.createCliTool).mock.calls;
      const ibCall = createCalls.find(call => call[0].name === 'openshell-image-builder');
      assert(ibCall);
      expect(ibCall[0].path).toBe(ibBundledPath);
      expect(ibCall[0].version).toBe('0.15.0');
    });

    test('uses process.resourcesPath with openshell-build-image subdir for image builder in production mode', async () => {
      vi.stubEnv('PROD', true);
      const ibBundledPath = join('/resources', 'openshell-build-image', 'openshell-build-image');
      const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
      Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });

      vi.mocked(existsSync).mockImplementation((p: PathLike) => String(p) === ibBundledPath);
      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === ibBundledPath) {
          return { stdout: 'openshell-build-image 0.15.0', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      try {
        await createManager().init();

        const ibCall = vi.mocked(cli.createCliTool).mock.calls.find(call => call[0].name === 'openshell-image-builder');
        assert(ibCall);
        expect(ibCall[0].path).toBe(ibBundledPath);
        expect(ibCall[0].version).toBe('0.15.0');
      } finally {
        if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
        else Reflect.deleteProperty(process, 'resourcesPath');
      }
    });

    test('prefers custom config path over all others', async () => {
      const customPath = '/custom/openshell';

      vi.mocked(configuration.getConfiguration).mockReturnValue({
        get: vi.fn().mockReturnValue(customPath),
        has: vi.fn(),
        update: vi.fn(),
      } as never);

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === customPath;
      });

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string) => {
        if (cmd === customPath) {
          return { stdout: 'openshell 0.5.0', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd}`);
      });

      const manager = createManager();
      await manager.init();

      expect(manager.getRegisteredPath()).toBe(customPath);
    });
  });

  describe('MXC (wxc-exec) discovery', () => {
    test('does not register wxc-exec on non-Windows platforms', async () => {
      vi.mocked(env).isWindows = false;

      const manager = createManager();
      await manager.init();

      const createCalls = vi.mocked(cli.createCliTool).mock.calls;
      const registeredNames = createCalls.map(call => call[0].name);
      expect(registeredNames).not.toContain('wxc-exec');
    });

    test('registers wxc-exec with bundled version from package.json', async () => {
      vi.mocked(env).isWindows = true;
      const platformArch = `${process.platform}-${process.arch}`;
      const bundledPath = join(EXTENSION_URI, 'assets', 'mxc', platformArch, 'wxc-exec.exe');

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        return String(p) === bundledPath;
      });

      const manager = createManager();
      await manager.init();

      const createCalls = vi.mocked(cli.createCliTool).mock.calls;
      const mxcCall = createCalls.find(call => call[0].name === 'wxc-exec');
      assert(mxcCall);
      expect(mxcCall[0].path).toBe(bundledPath);
      expect(mxcCall[0].version).toBe('0.8.0');
      expect(mxcCall[0].installationSource).toBe('extension');
    });

    test('registers wxc-exec with version from marker file in extension storage', async () => {
      vi.mocked(env).isWindows = true;
      const storageBinaryPath = join(STORAGE_PATH, 'bin', 'wxc-exec.exe');
      const versionFilePath = join(STORAGE_PATH, 'bin', '.mxc-version');

      vi.mocked(configuration.getConfiguration).mockReturnValue({
        get: vi.fn().mockImplementation((key: string) => {
          if (key === 'binary.resolution') return 'storage,bundled,system';
          return undefined;
        }),
        has: vi.fn(),
        update: vi.fn(),
      } as never);

      vi.mocked(existsSync).mockImplementation((p: PathLike) => {
        const s = String(p);
        return s === storageBinaryPath || s === versionFilePath;
      });

      vi.mocked(readFileSync).mockImplementation((p: PathLike | number) => {
        const s = String(p);
        if (s === versionFilePath) {
          return `0.7.0-${process.platform}-${process.arch}`;
        }
        return JSON.stringify({
          openshellVersion: '0.1.0',
          openshellImageBuilderVersion: '0.1.0',
          mxcVersion: '0.8.0',
        });
      });

      const manager = createManager();
      await manager.init();

      const createCalls = vi.mocked(cli.createCliTool).mock.calls;
      const mxcCall = createCalls.find(call => call[0].name === 'wxc-exec');
      assert(mxcCall);
      expect(mxcCall[0].path).toBe(storageBinaryPath);
      expect(mxcCall[0].version).toBe('0.7.0');
      expect(mxcCall[0].installationSource).toBe('extension');
    });

    test('registers wxc-exec from system PATH with no version', async () => {
      vi.mocked(env).isWindows = true;

      vi.mocked(existsSync).mockReturnValue(false);

      vi.mocked(extensionProcess.exec).mockImplementation(async (cmd: string, args?: string[]) => {
        if (cmd === 'where' && args?.[0] === 'wxc-exec') {
          return { stdout: 'C:\\Windows\\wxc-exec.exe\n', stderr: '', command: cmd };
        }
        throw new Error(`unexpected exec: ${cmd} ${args?.join(' ')}`);
      });

      const manager = createManager();
      await manager.init();

      const createCalls = vi.mocked(cli.createCliTool).mock.calls;
      const mxcCall = createCalls.find(call => call[0].name === 'wxc-exec');
      assert(mxcCall);
      expect(mxcCall[0].path).toBe('C:\\Windows\\wxc-exec.exe');
      expect(mxcCall[0].version).toBeUndefined();
      expect(mxcCall[0].installationSource).toBe('external');
    });

    test('registers wxc-exec as installer-only entry when not found', async () => {
      vi.mocked(env).isWindows = true;
      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(extensionProcess.exec).mockRejectedValue(new Error('not found'));

      const manager = createManager();
      await manager.init();

      const createCalls = vi.mocked(cli.createCliTool).mock.calls;
      const mxcCall = createCalls.find(call => call[0].name === 'wxc-exec');
      assert(mxcCall);
      expect(mxcCall[0].path).toBeUndefined();
      expect(mxcCall[0].version).toBeUndefined();
      expect(mxcCall[0].installationSource).toBe('extension');
    });
  });
});
