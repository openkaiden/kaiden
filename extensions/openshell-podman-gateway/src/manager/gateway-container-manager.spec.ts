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

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';

import { env } from '@openkaiden/api';
import type { ContainerExtensionAPI, EndpointConnection } from '@openkaiden/container-extension-api';
// eslint-disable-next-line import/no-extraneous-dependencies
import DockerModem from 'docker-modem';
// eslint-disable-next-line import/no-extraneous-dependencies
import Dockerode from 'dockerode';
import { Container } from 'inversify';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { AdmissionHookHelper } from '/@/helper/admission-hook-helper';
import { MachineHelper } from '/@/helper/machine-helper';
import type { Info } from '/@/helper/podman-info';
import { ContainerExtensionAPISymbol, ExtensionContextSymbol } from '/@/inject/symbol';

import { GATEWAY_IMAGE, GatewayContainerManager } from './gateway-container-manager';

vi.mock(import('node:timers/promises'));

vi.mock('node:fs/promises', () => ({
  rm: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line import/no-extraneous-dependencies
vi.mock(import('dockerode'));
// eslint-disable-next-line import/no-extraneous-dependencies
vi.mock(import('docker-modem'));
vi.mock(import('/@/helper/machine-helper'));
vi.mock(import('/@/helper/admission-hook-helper'));

const containerMock = new Dockerode.Container({}, 'container123');
const disposableMock = {
  dispose: vi.fn().mockResolvedValue(undefined),
};

const endpointMock: EndpointConnection = {
  path: '/test/path',
  dockerode: new Dockerode(),
};

let gatewayContainerManager: GatewayContainerManager;
let containerExtensionAPIMock: ContainerExtensionAPI;
let onEndpointsChangedCallback: (() => void) | undefined;
let onContainersChangedCallback: (() => void) | undefined;
// the gateway answers on its published port, which is random for new containers
const gatewayProbe = vi.fn<(info: { request: Request }) => Response>();
const server = setupServer(http.get(/^http:\/\/localhost:\d+\/$/, gatewayProbe));
server.listen({ onUnhandledRequest: 'error' });
let extensionContextMock: { storagePath: string; subscriptions: unknown[] };

const fakeInfo: Info = {
  host: {
    arch: 'amd64',
    buildahVersion: '1.33.0',
    cgroupManager: 'systemd',
    cgroupVersion: 'v2',
    cgroupControllers: [],
    conmon: { package: '', path: '/usr/bin/conmon', version: '2.1.7' },
    cpus: 4,
    cpuUtilization: { userPercent: 10, systemPercent: 5, idlePercent: 85 },
    databaseBackend: 'sqlite',
    distribution: { distribution: 'fedora', variant: '', version: '39' },
    eventLogger: 'journald',
    hostname: 'test-host',
    idMappings: { gidmap: [], uidmap: [] },
    kernel: '6.5.0',
    logDriver: 'journald',
    memFree: 4096,
    memTotal: 16384,
    networkBackend: 'netavark',
    ociRuntime: { name: 'crun', package: '', path: '/usr/bin/crun', version: '1.8.7' },
    os: 'linux',
    remoteSocket: { path: '/run/podman/podman.sock', exists: true },
    serviceIsRemote: false,
    security: {
      apparmorEnabled: false,
      capabilities: '',
      rootless: true,
      seccompEnabled: true,
      seccompProfilePath: '',
      selinuxEnabled: true,
    },
    slirp4netns: { executable: '/usr/bin/slirp4netns', package: '', version: '1.2.0' },
    swapFree: 0,
    swapTotal: 0,
    uptime: '24h',
    linkmode: 'dynamic',
  },
  store: {
    configFile: '/etc/containers/storage.conf',
    containerStore: { number: 2, paused: 0, running: 1, stopped: 1 },
    graphDriverName: 'overlay',
    graphOptions: {},
    graphRoot: '/var/lib/containers/storage',
    graphRootAllocated: 100000,
    graphRootUsed: 50000,
    graphStatus: {
      'Backing Filesystem': 'extfs',
      'Native Overlay Diff': 'true',
      'Supports d_type': 'true',
      'Using metacopy': 'false',
    },
    imageCopyTmpDir: '/var/tmp',
    imageStore: { number: 5 },
    runRoot: '/run/containers/storage',
    volumePath: '/var/lib/containers/storage/volumes',
    transientStore: false,
  },
  registries: { search: ['docker.io'] },
  plugins: { volume: ['local'], network: ['bridge'], log: ['journald'], authorization: null },
  version: {
    APIVersion: '4.2.0',
    Version: '4.7.0',
    GoVersion: 'go1.21',
    GitCommit: 'abc123',
    BuiltTime: '2024-01-01T00:00:00Z',
    Built: 1704067200,
    OsArch: 'linux/amd64',
    Os: 'linux',
  },
};

const HOOK_DIR = 'C:\\Program Files\\Kaiden\\resources\\openshell-admission-hook';
// tar archive of the certificates folder, as read from the certificate container
const CERTS_ARCHIVE = Buffer.from('kaiden-certs archive');
// tar archive of the admission hook folder, as created by the admission hook helper
const HOOK_ARCHIVE = Buffer.from('kaiden-hook archive');

function containerInfo(info: Pick<Dockerode.ContainerInfo, 'Id' | 'State' | 'Labels'>): Dockerode.ContainerInfo {
  return {
    Names: [`/${info.Id}`],
    Image: GATEWAY_IMAGE,
    ImageID: 'sha256:gateway',
    Command: '/kaiden-hook/openshell-admission-hook',
    Created: 1767225600,
    Ports: [],
    Status: info.State,
    HostConfig: { NetworkMode: 'bridge' },
    NetworkSettings: { Networks: {} },
    Mounts: [],
    ...info,
  };
}

function containerInspectInfo(state: { Running: boolean; ExitCode: number }): Dockerode.ContainerInspectInfo {
  return {
    Id: 'container123',
    Created: '2026-01-01T00:00:00Z',
    Path: '/kaiden-hook/openshell-admission-hook',
    Args: [],
    State: {
      Status: state.Running ? 'running' : 'exited',
      Running: state.Running,
      Paused: false,
      Restarting: false,
      OOMKilled: false,
      Dead: false,
      Pid: state.Running ? 1 : 0,
      ExitCode: state.ExitCode,
      Error: '',
      StartedAt: '2026-01-01T00:00:00Z',
      FinishedAt: state.Running ? '0001-01-01T00:00:00Z' : '2026-01-01T00:01:00Z',
    },
    Image: GATEWAY_IMAGE,
    ResolvConfPath: '',
    HostnamePath: '',
    HostsPath: '',
    LogPath: '',
    Name: '/gateway',
    RestartCount: 0,
    Driver: 'overlay',
    Platform: 'linux',
    MountLabel: '',
    ProcessLabel: '',
    AppArmorProfile: '',
    HostConfig: {},
    GraphDriver: { Name: 'overlay', Data: { DeviceId: '', DeviceName: '', DeviceSize: '' } },
    Mounts: [],
    Config: {
      Hostname: 'gateway',
      Domainname: '',
      User: '0',
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      ExposedPorts: {},
      Tty: false,
      OpenStdin: false,
      StdinOnce: false,
      Env: [],
      Cmd: [],
      Image: GATEWAY_IMAGE,
      Volumes: {},
      WorkingDir: '',
      Labels: {},
    },
    NetworkSettings: {
      Bridge: '',
      SandboxID: '',
      HairpinMode: false,
      LinkLocalIPv6Address: '',
      LinkLocalIPv6PrefixLen: 0,
      Ports: {},
      SandboxKey: '',
      EndpointID: '',
      Gateway: '',
      GlobalIPv6Address: '',
      GlobalIPv6PrefixLen: 0,
      IPAddress: '',
      IPPrefixLen: 0,
      IPv6Gateway: '',
      MacAddress: '',
      Networks: {},
    },
  };
}

beforeEach(async () => {
  // cancels any recovery retry still scheduled by the previous test's manager
  gatewayContainerManager?.dispose();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  console.error = vi.fn();
  console.log = vi.fn();
  AbortSignal.timeout = vi.fn();
  onEndpointsChangedCallback = undefined;

  vi.mocked(Dockerode.Container.prototype.start).mockResolvedValue(undefined);
  vi.mocked(Dockerode.Container.prototype.inspect).mockResolvedValue(
    containerInspectInfo({ Running: true, ExitCode: 0 }),
  );
  vi.mocked(setTimeout).mockResolvedValue(undefined);
  server.resetHandlers();
  // the gateway answers 404 on its root path
  gatewayProbe.mockImplementation(() => new HttpResponse(null, { status: 404 }));
  onContainersChangedCallback = undefined;
  vi.mocked(Dockerode.Container.prototype.wait).mockResolvedValue({ StatusCode: 0 });
  vi.mocked(Dockerode.Container.prototype.remove).mockResolvedValue(undefined);
  // a stream can only be read once: each certificate container returns its own
  vi.mocked(Dockerode.Container.prototype.getArchive).mockImplementation(async () => Readable.from([CERTS_ARCHIVE]));
  vi.mocked(Dockerode.Container.prototype.putArchive).mockResolvedValue(new PassThrough());
  vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([]);
  vi.mocked(Dockerode.prototype.createContainer).mockResolvedValue(containerMock);
  vi.mocked(Dockerode.prototype.getContainer).mockReturnValue(containerMock);
  vi.mocked(Dockerode.prototype.getImage).mockReturnValue(new Dockerode.Image({}, GATEWAY_IMAGE));
  vi.mocked(Dockerode.Image.prototype.inspect).mockRejectedValue(new Error('no such image'));
  vi.mocked(Dockerode.prototype.pull).mockResolvedValue({} as unknown as NodeJS.ReadableStream);

  containerExtensionAPIMock = {
    getEndpoints: vi.fn().mockReturnValue([endpointMock]),
    onContainersChanged: vi.fn().mockImplementation((cb: () => void) => {
      onContainersChangedCallback = cb;
      return disposableMock;
    }),
    onEndpointsChanged: vi.fn().mockImplementation((cb: () => void) => {
      onEndpointsChangedCallback = cb;
      return disposableMock;
    }),
  } as unknown as ContainerExtensionAPI;

  extensionContextMock = {
    storagePath: '/test/storage',
    subscriptions: [],
  };

  const container = new Container();
  container.bind(GatewayContainerManager).toSelf();
  container.bind(ContainerExtensionAPISymbol).toConstantValue(containerExtensionAPIMock);
  container.bind(ExtensionContextSymbol).toConstantValue(extensionContextMock);
  container.bind(MachineHelper).toSelf().inSingletonScope();
  container.bind(AdmissionHookHelper).toSelf().inSingletonScope();

  gatewayContainerManager = await container.getAsync<GatewayContainerManager>(GatewayContainerManager);

  vi.mocked(MachineHelper.prototype.getInfo).mockResolvedValue(fakeInfo);
  vi.mocked(MachineHelper.prototype.getSocketPathFromInfo).mockReturnValue('/run/podman/podman.sock');
  vi.mocked(MachineHelper.prototype.getLocalDataDir).mockReturnValue('/home/user/.local');
  vi.mocked(AdmissionHookHelper.prototype.getHookDirectory).mockReturnValue(HOOK_DIR);
  vi.mocked(AdmissionHookHelper.prototype.getAdmissionHookBinary).mockReturnValue('openshell-admission-hook');
  vi.mocked(AdmissionHookHelper.prototype.createHookArchive).mockResolvedValue(HOOK_ARCHIVE);
});

// a signal whose deadline has already passed
function timedOutSignal(): AbortSignal {
  return AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
}

// an inspection that only settles when its request is aborted
function hangingInspect(options?: Dockerode.ContainerInspectOptions): Promise<Dockerode.ContainerInspectInfo> {
  return new Promise((_resolve, reject) => {
    const signal = options?.abortSignal;
    if (signal?.aborted) {
      reject(signal.reason);
    }
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
}

async function expectGatewayMetadata(endpoint: string | RegExp): Promise<void> {
  expect(writeFile).toHaveBeenCalledWith(
    join(gatewayContainerManager.getOpenshellGatewaysDir(), 'kaiden', 'metadata.json'),
    expect.toSatisfy(str => {
      expect(JSON.parse(str)).toEqual({
        name: 'kaiden',
        gateway_endpoint: typeof endpoint === 'string' ? endpoint : expect.stringMatching(endpoint),
        is_remote: false,
        gateway_port: 0,
        auth_mode: 'plaintext',
      });
      return true;
    }),
    'utf-8',
  );
}

// returns distinct handles for the certificate container and the gateway container, created in that order
function certAndGatewayContainers(): { cert: Dockerode.Container; gateway: Dockerode.Container } {
  const cert = new Dockerode.Container({}, 'cert-container');
  const gateway = new Dockerode.Container({}, 'gateway-container');
  vi.mocked(Dockerode.Container.prototype.remove).mockResolvedValue(undefined);
  vi.mocked(Dockerode.prototype.createContainer).mockResolvedValueOnce(cert).mockResolvedValueOnce(gateway);
  return { cert, gateway };
}

function setupFollowProgress(): void {
  endpointMock.dockerode.modem = new DockerModem();
  vi.mocked(endpointMock.dockerode.modem.followProgress).mockImplementation((_stream, onFinished) => {
    onFinished(null, []);
  });
}

describe('GatewayContainerManager', () => {
  test('should do nothing on non-Windows platforms', async () => {
    Object.defineProperty(env, 'isWindows', { value: false, configurable: true });

    await gatewayContainerManager.init();

    expect(containerExtensionAPIMock.getEndpoints).not.toHaveBeenCalled();
  });

  test('should register onEndpointsChanged listener on Windows', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(containerExtensionAPIMock.onEndpointsChanged).toHaveBeenCalled();
  });

  test('should skip when no endpoints are available', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();
  });

  test('should retry setup when endpoints become available', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValueOnce([]);
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();

    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([endpointMock]);

    onEndpointsChangedCallback?.();

    // setup is queued behind the previous attempt, so it starts asynchronously
    await vi.waitFor(() => expect(Dockerode.prototype.listContainers).toHaveBeenCalled());
  });

  test('should start existing stopped container', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });

    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'exited',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.getContainer).toHaveBeenCalledWith('gateway-container-123');
    expect(Dockerode.Container.prototype.start).toHaveBeenCalled();
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
  });

  test('should use existing running container without starting', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });

    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.start).not.toHaveBeenCalled();
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
  });

  test('should create new container when none exists', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.pull).toHaveBeenCalledWith(GATEWAY_IMAGE);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Image: GATEWAY_IMAGE,
        Labels: expect.objectContaining({
          'ai.openkaiden.openshell-podman-gateway': 'true',
        }),
      }),
    );
    expect(Dockerode.Container.prototype.start).toHaveBeenCalled();
  });

  test('should skip image pull when image already exists locally', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    vi.mocked(Dockerode.Image.prototype.inspect).mockResolvedValue({} as unknown as Dockerode.ImageInspectInfo);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.getImage).toHaveBeenCalledWith(GATEWAY_IMAGE);
    expect(Dockerode.prototype.pull).not.toHaveBeenCalled();
    expect(Dockerode.prototype.createContainer).toHaveBeenCalled();
  });

  test('should pull image when it does not exist locally', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    vi.mocked(Dockerode.Image.prototype.inspect).mockRejectedValue(new Error('no such image'));

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.getImage).toHaveBeenCalledWith(GATEWAY_IMAGE);
    expect(Dockerode.prototype.pull).toHaveBeenCalledWith(GATEWAY_IMAGE);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalled();
  });

  test('should create container with correct port configuration', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const createCalls = vi.mocked(Dockerode.prototype.createContainer).mock.calls;
    const gatewayCreateCall = createCalls[1]![0]!;
    const portLabel = gatewayCreateCall.Labels!['ai.openkaiden.openshell-podman-gateway.port'];
    const port = parseInt(portLabel!, 10);

    expect(port).toBeGreaterThanOrEqual(1024);
    expect(port).toBeLessThan(65536);

    expect(gatewayCreateCall.Entrypoint).toEqual(['/kaiden-hook/openshell-admission-hook']);
    expect(gatewayCreateCall.Cmd).toEqual([
      'launch',
      '--',
      '/usr/local/bin/openshell-gateway',
      '--port',
      String(port),
      '--disable-tls',
      '--bind-address',
      '0.0.0.0',
      '--config',
      '/kaiden/gateway.toml',
    ]);
    expect(gatewayCreateCall.HostConfig!.PortBindings).toEqual({
      [`${port}/tcp`]: [{ HostPort: String(port) }],
    });
  });

  test('should copy the admission hook to /kaiden-hook in the gateway container instead of bind mounting it', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const { gateway } = certAndGatewayContainers();

    await gatewayContainerManager.init();

    expect(AdmissionHookHelper.prototype.createHookArchive).toHaveBeenCalledWith(HOOK_DIR, '/kaiden-hook');
    expect(Dockerode.Container.prototype.putArchive).toHaveBeenCalledWith(HOOK_ARCHIVE, { path: '/' });
    expect(vi.mocked(Dockerode.Container.prototype.putArchive).mock.contexts).toContain(gateway);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Labels: expect.objectContaining({ 'ai.openkaiden.openshell-podman-gateway.hook': 'true' }),
        HostConfig: expect.objectContaining({
          Mounts: expect.not.arrayContaining([expect.objectContaining({ Target: '/kaiden-hook' })]),
        }),
      }),
    );
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Labels: expect.objectContaining({ 'ai.openkaiden.openshell-podman-gateway.hook': 'true' }),
        HostConfig: expect.objectContaining({
          Mounts: expect.not.arrayContaining([expect.objectContaining({ Source: HOOK_DIR })]),
        }),
      }),
    );
  });

  test('should not create any container when the admission hook archive cannot be created', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const readError = new Error('EACCES: permission denied');
    vi.mocked(AdmissionHookHelper.prototype.createHookArchive).mockRejectedValue(readError);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      readError,
    );
  });

  test('should remove the gateway container without starting it when the admission hook cannot be copied', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const { cert, gateway } = certAndGatewayContainers();
    const copyError = new Error('container storage unavailable');
    vi.mocked(Dockerode.Container.prototype.putArchive).mockImplementation(async (file: unknown) => {
      if (file === HOOK_ARCHIVE) {
        throw copyError;
      }
      return new PassThrough();
    });
    const started: Dockerode.Container[] = [];
    vi.mocked(Dockerode.Container.prototype.start).mockImplementation(async function (this: Dockerode.Container) {
      started.push(this);
    });

    await gatewayContainerManager.init();

    expect(started).toEqual([cert]);
    expect(vi.mocked(Dockerode.Container.prototype.remove).mock.contexts).toEqual([cert, gateway]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({
        message: expect.stringContaining('failed to copy the admission hook to /kaiden-hook in gateway container'),
        cause: copyError,
      }),
    );
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should not create the gateway container when the admission hook binary is missing', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(AdmissionHookHelper.prototype.getHookDirectory).mockReturnValue(undefined);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.pull).not.toHaveBeenCalled();
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({ message: expect.stringContaining('openshell-admission-hook binary not found') }),
    );
  });

  test('should replace an existing container that does not run the admission hook', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'legacy-gateway',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.getContainer).toHaveBeenCalledWith('legacy-gateway');
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Entrypoint: ['/kaiden-hook/openshell-admission-hook'],
        Labels: expect.objectContaining({ 'ai.openkaiden.openshell-podman-gateway.hook': 'true' }),
      }),
    );
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should still create a new container when the existing container cannot be removed', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'legacy-gateway',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
        },
      }),
    ]);
    const removeError = new Error('container is in use');
    vi.mocked(Dockerode.Container.prototype.remove).mockRejectedValueOnce(removeError);
    containerMock.id = 'legacy-gateway';

    await gatewayContainerManager.init();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to remove gateway container legacy-gateway'),
      removeError,
    );
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Entrypoint: ['/kaiden-hook/openshell-admission-hook'],
        Labels: expect.objectContaining({ 'ai.openkaiden.openshell-podman-gateway.hook': 'true' }),
      }),
    );
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should keep an existing container without the admission hook when the hook binary is missing', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'legacy-gateway',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
        },
      }),
    ]);
    vi.mocked(AdmissionHookHelper.prototype.getHookDirectory).mockReturnValue(undefined);

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.remove).not.toHaveBeenCalled();
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
  });

  test.each([
    '/home/user/.local',
    '/root/.local',
  ])('should mount openshell state and share folders from %s at the same path and point XDG dirs to them', async localDataDir => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(MachineHelper.prototype.getLocalDataDir).mockReturnValue(localDataDir);

    await gatewayContainerManager.init();

    expect(MachineHelper.prototype.getInfo).toHaveBeenCalledWith(endpointMock.dockerode);
    expect(MachineHelper.prototype.getLocalDataDir).toHaveBeenCalledWith(fakeInfo);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Env: expect.arrayContaining([`XDG_STATE_HOME=${localDataDir}/state`, `XDG_DATA_HOME=${localDataDir}/share`]),
        HostConfig: expect.objectContaining({
          Mounts: expect.arrayContaining([
            {
              Source: `${localDataDir}/state/openshell`,
              Type: 'bind',
              Target: `${localDataDir}/state/openshell`,
            },
            {
              Source: `${localDataDir}/share/openshell`,
              Type: 'bind',
              Target: `${localDataDir}/share/openshell`,
            },
          ]),
        }),
      }),
    );
  });

  test('should mount the container engine socket from the engine info', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(MachineHelper.prototype.getSocketPathFromInfo).toHaveBeenCalledWith(fakeInfo);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        HostConfig: expect.objectContaining({
          Mounts: expect.arrayContaining([
            {
              Source: '/run/podman/podman.sock',
              Type: 'bind',
              Target: '/run/user/0/podman/podman.sock',
            },
          ]),
        }),
      }),
    );
  });

  test('should mount the system drive from SYSTEMDRIVE', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.stubEnv('SYSTEMDRIVE', 'D:');

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        HostConfig: expect.objectContaining({
          Mounts: expect.arrayContaining([
            {
              Source: '/mnt/d',
              Type: 'bind',
              Target: '/mnt/d',
            },
          ]),
        }),
      }),
    );
  });

  test('should register gateway metadata after container is running', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(mkdir).toHaveBeenCalledWith(join(gatewayContainerManager.getOpenshellGatewaysDir(), 'kaiden'), {
      recursive: true,
    });
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should register gateway with existing container port', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });

    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '54321',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    await expectGatewayMetadata('http://localhost:54321');
  });

  test('should remove the created container when registration fails', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const writeError = new Error('access denied');
    vi.mocked(writeFile).mockImplementation(async path => {
      if (String(path).endsWith('metadata.json')) {
        throw writeError;
      }
    });

    await gatewayContainerManager.init();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({ message: `failed to register gateway 'kaiden'`, cause: writeError }),
    );
    // cert container, then the gateway container that could not be registered
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledTimes(2);
    expect(Dockerode.Container.prototype.remove).toHaveBeenNthCalledWith(2, { force: true });
  });

  test('should create a new gateway on the next attempt after a failed registration', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(writeFile).mockImplementation(async path => {
      if (String(path).endsWith('metadata.json')) {
        throw new Error('access denied');
      }
    });

    await gatewayContainerManager.init();

    vi.mocked(writeFile).mockReset().mockResolvedValue(undefined);

    await gatewayContainerManager.trySetupGateway();

    // cert and gateway containers for each attempt
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(4);
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should keep a reused container and retry its registration on the next attempt', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);
    vi.mocked(writeFile).mockRejectedValueOnce(new Error('access denied'));

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.remove).not.toHaveBeenCalled();

    await gatewayContainerManager.trySetupGateway();

    await expectGatewayMetadata('http://localhost:12345');
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
  });

  test('should remove the created container when it fails to start', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const startError = new Error('port already in use');
    // the cert container starts, the gateway container does not
    vi.mocked(Dockerode.Container.prototype.start).mockResolvedValueOnce(undefined).mockRejectedValueOnce(startError);

    await gatewayContainerManager.init();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      startError,
    );
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledTimes(2);
    expect(Dockerode.Container.prototype.remove).toHaveBeenNthCalledWith(2, { force: true });
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should create a single gateway when setups overlap', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const { promise: pullDone, resolve: finishPull } = Promise.withResolvers<void>();
    vi.mocked(endpointMock.dockerode.modem.followProgress).mockImplementation((_stream, onFinished) => {
      pullDone.then(() => onFinished(null, [])).catch(() => {});
    });

    const first = gatewayContainerManager.trySetupGateway();
    const second = gatewayContainerManager.trySetupGateway();
    finishPull();
    await Promise.all([first, second]);

    // cert container and gateway container, created once
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(2);
    expect(Dockerode.prototype.pull).toHaveBeenCalledOnce();
    expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.any(String), 'utf-8');
    expect(writeFile).toHaveBeenCalledTimes(2);
  });

  test('should replace a legacy container only once when setups overlap', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValueOnce([
      containerInfo({
        Id: 'legacy-gateway',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
        },
      }),
    ]);

    await Promise.all([gatewayContainerManager.trySetupGateway(), gatewayContainerManager.trySetupGateway()]);

    expect(Dockerode.prototype.getContainer).toHaveBeenCalledOnce();
    expect(Dockerode.prototype.getContainer).toHaveBeenCalledWith('legacy-gateway');
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(2);
    expect(Dockerode.prototype.listContainers).toHaveBeenCalledOnce();
  });

  test('should run a queued setup after the previous one failed', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(Dockerode.prototype.pull).mockRejectedValueOnce(new Error('registry unreachable'));

    await Promise.all([gatewayContainerManager.trySetupGateway(), gatewayContainerManager.trySetupGateway()]);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({ message: 'registry unreachable' }),
    );
    expect(Dockerode.prototype.pull).toHaveBeenCalledTimes(2);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(2);
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should wait for the gateway to answer before registering it', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    gatewayProbe.mockReturnValueOnce(HttpResponse.error()).mockReturnValueOnce(HttpResponse.error());

    await gatewayContainerManager.init();

    expect(gatewayProbe).toHaveBeenCalledTimes(3);
    expect(gatewayProbe).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ url: expect.stringMatching(/^http:\/\/localhost:\d+\/$/) }),
      }),
    );
    expect(setTimeout).toHaveBeenCalledTimes(2);
    expect(setTimeout).toHaveBeenCalledWith(1_000);
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should remove a new gateway container that exits before answering', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    gatewayProbe.mockImplementation(() => HttpResponse.error());
    vi.mocked(Dockerode.Container.prototype.inspect)
      .mockResolvedValueOnce(containerInspectInfo({ Running: true, ExitCode: 0 }))
      .mockResolvedValue(containerInspectInfo({ Running: false, ExitCode: 1 }));
    const { cert, gateway } = certAndGatewayContainers();

    await gatewayContainerManager.init();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({ message: 'gateway container exited with code 1' }),
    );
    // the cert container, then the gateway container that never answered
    expect(cert.remove).toHaveBeenCalledOnce();
    expect(gateway.remove).toHaveBeenCalledOnce();
    expect(gateway.remove).toHaveBeenCalledWith({ force: true });
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should give up on a new gateway container that never answers', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    gatewayProbe.mockImplementation(() => HttpResponse.error());
    const { cert, gateway } = certAndGatewayContainers();

    await gatewayContainerManager.init();

    expect(gatewayProbe).toHaveBeenCalledTimes(60);
    expect(setTimeout).toHaveBeenCalledTimes(59);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({ message: expect.stringContaining('did not become ready after 60 attempts') }),
    );
    expect(cert.remove).toHaveBeenCalledOnce();
    expect(gateway.remove).toHaveBeenCalledOnce();
    expect(gateway.remove).toHaveBeenCalledWith({ force: true });
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  describe('reused gateway container that fails to start', () => {
    function reusedGateway(): void {
      Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
      setupFollowProgress();
      vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
        containerInfo({
          Id: 'gateway-container-123',
          State: 'exited',
          Labels: {
            'ai.openkaiden.openshell-podman-gateway': 'true',
            'ai.openkaiden.openshell-podman-gateway.port': '12345',
            'ai.openkaiden.openshell-podman-gateway.hook': 'true',
          },
        }),
      ]);
    }

    async function expectReplaced(): Promise<void> {
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('gateway container gateway-container-123 failed to start, replacing it'),
        expect.anything(),
      );
      expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
      expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          Labels: expect.objectContaining({ 'ai.openkaiden.openshell-podman-gateway.hook': 'true' }),
        }),
      );
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('does not run the admission hook'));
      await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
    }

    test('should replace a reused gateway container that exits on start', async () => {
      reusedGateway();
      vi.mocked(Dockerode.Container.prototype.inspect).mockResolvedValueOnce(
        containerInspectInfo({ Running: false, ExitCode: 2 }),
      );

      await gatewayContainerManager.init();

      await expectReplaced();
    });

    test('should replace a reused gateway container that cannot be started', async () => {
      reusedGateway();
      vi.mocked(Dockerode.Container.prototype.start).mockRejectedValueOnce(new Error('mount source does not exist'));

      await gatewayContainerManager.init();

      await expectReplaced();
    });

    test('should replace a reused gateway container that exits after an inspection failure', async () => {
      reusedGateway();
      gatewayProbe.mockReturnValueOnce(HttpResponse.error());
      vi.mocked(Dockerode.Container.prototype.inspect)
        .mockRejectedValueOnce(new Error('engine busy'))
        .mockResolvedValueOnce(containerInspectInfo({ Running: false, ExitCode: 2 }));

      await gatewayContainerManager.init();

      await expectReplaced();
    });

    test('should replace a reused gateway container that never answers', async () => {
      reusedGateway();
      for (let i = 0; i < 60; i++) {
        gatewayProbe.mockReturnValueOnce(HttpResponse.error());
      }

      await gatewayContainerManager.init();

      await expectReplaced();
    });
  });

  describe('reused gateway container that cannot be inspected', () => {
    function runningReusedGateway(): void {
      Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
      vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
        containerInfo({
          Id: 'gateway-container-123',
          State: 'running',
          Labels: {
            'ai.openkaiden.openshell-podman-gateway': 'true',
            'ai.openkaiden.openshell-podman-gateway.port': '12345',
            'ai.openkaiden.openshell-podman-gateway.hook': 'true',
          },
        }),
      ]);
    }

    test('should reuse a serving gateway when its inspection fails', async () => {
      runningReusedGateway();
      vi.mocked(Dockerode.Container.prototype.inspect).mockRejectedValueOnce(new Error('engine busy'));

      await gatewayContainerManager.init();

      expect(Dockerode.Container.prototype.remove).not.toHaveBeenCalled();
      expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
      await expectGatewayMetadata('http://localhost:12345');
    });

    test('should reuse a serving gateway when its inspection times out', async () => {
      runningReusedGateway();
      // the first signal bounds the first inspection, which never answers until it is aborted
      vi.mocked(AbortSignal.timeout).mockReturnValueOnce(timedOutSignal());
      vi.mocked(Dockerode.Container.prototype.inspect).mockImplementationOnce(hangingInspect);

      await gatewayContainerManager.init();

      expect(Dockerode.Container.prototype.inspect).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
      expect(AbortSignal.timeout).toHaveBeenCalledWith(5_000);
      expect(Dockerode.Container.prototype.remove).not.toHaveBeenCalled();
      expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
      await expectGatewayMetadata('http://localhost:12345');
    });

    test('should set the gateway up again when the inspection of its container times out', async () => {
      runningReusedGateway();
      await gatewayContainerManager.init();
      vi.mocked(Dockerode.prototype.listContainers).mockClear();
      vi.mocked(Dockerode.Container.prototype.inspect).mockClear().mockImplementationOnce(hangingInspect);
      vi.mocked(AbortSignal.timeout).mockReturnValueOnce(timedOutSignal());

      await gatewayContainerManager.checkGateway();

      expect(Dockerode.Container.prototype.inspect).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
      expect(AbortSignal.timeout).toHaveBeenCalledWith(5_000);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('within 5s, assuming it is stopped'));
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('stopped, setting it up again'));
      expect(Dockerode.prototype.listContainers).toHaveBeenCalled();

      // the gateway is still registered: setup has nothing to do
      vi.mocked(Dockerode.prototype.listContainers).mockClear();
      await gatewayContainerManager.trySetupGateway();
      expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();
    });
  });

  test('should set the gateway up again when its container stops', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.start).not.toHaveBeenCalled();

    // the gateway stops: the change event sees it stopped, then setup restarts it
    vi.mocked(Dockerode.Container.prototype.inspect).mockResolvedValueOnce(
      containerInspectInfo({ Running: false, ExitCode: 137 }),
    );
    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'exited',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);
    vi.mocked(writeFile).mockClear();

    onContainersChangedCallback?.();

    await vi.waitFor(() => expect(Dockerode.Container.prototype.start).toHaveBeenCalledOnce());
    await vi.waitFor(() => expectGatewayMetadata('http://localhost:12345'));
  });

  test('should do nothing on container changes while the gateway is running', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();
    vi.mocked(Dockerode.prototype.listContainers).mockClear();
    vi.mocked(Dockerode.prototype.createContainer).mockClear();

    await gatewayContainerManager.checkGateway();

    expect(Dockerode.Container.prototype.inspect).toHaveBeenCalled();
    expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
  });

  test('should not set up a gateway on container changes before the first registration', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValueOnce([]);

    await gatewayContainerManager.init();
    await gatewayContainerManager.checkGateway();

    expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();
  });

  test('should stop setting a stopped gateway up again after 3 failed attempts', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    // the gateway stops and every new container exits before answering
    vi.mocked(Dockerode.Container.prototype.inspect).mockResolvedValue(
      containerInspectInfo({ Running: false, ExitCode: 1 }),
    );
    vi.mocked(Dockerode.prototype.createContainer).mockClear();

    for (let i = 0; i < 5; i++) {
      await gatewayContainerManager.checkGateway();
    }

    // cert and gateway containers for each of the 3 attempts
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(6);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not be set up again after 3 attempts'));
  });

  describe('recovery retries', () => {
    const hookedGateway = (state: string): Dockerode.ContainerInfo[] => [
      containerInfo({
        Id: 'gateway-container-123',
        State: state,
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '12345',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ];

    // registers the gateway, then makes it stop and the first recovery attempt fail before any container is created
    async function stopGatewayAndFailFirstRecovery(): Promise<void> {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
      vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue(hookedGateway('running'));
      await gatewayContainerManager.init();

      vi.mocked(Dockerode.Container.prototype.inspect).mockResolvedValueOnce(
        containerInspectInfo({ Running: false, ExitCode: 137 }),
      );
      vi.mocked(Dockerode.prototype.listContainers).mockClear().mockRejectedValue(new Error('engine unavailable'));
      await gatewayContainerManager.checkGateway();
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledOnce();
    }

    test('should retry a failed recovery after 5s without any container event', async () => {
      await stopGatewayAndFailFirstRecovery();
      vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue(hookedGateway('exited'));
      vi.mocked(writeFile).mockClear();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      // the retry starts right at the 5s deadline
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);

      await vi.waitFor(() => expectGatewayMetadata('http://localhost:12345'));
      expect(Dockerode.Container.prototype.start).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    test('should retry after 5s then 10s and stop after 3 failed attempts', async () => {
      await stopGatewayAndFailFirstRecovery();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(9_999);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(3);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('could not be set up again after 3 attempts'));
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(3);
    });

    test('should replace the scheduled retry when a container event triggers an attempt first', async () => {
      await stopGatewayAndFailFirstRecovery();

      // container event at 2s, before the 5s retry: second attempt, which fails and schedules the third one 10s later
      await vi.advanceTimersByTimeAsync(2_000);
      await gatewayContainerManager.checkGateway();
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      // no attempt at 5s (the replaced retry) nor at 10s (10s after the first failure)
      await vi.advanceTimersByTimeAsync(3_000);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);

      // the third attempt runs at 12s, 10s after the second failure
      await vi.advanceTimersByTimeAsync(1_999);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(3);
    });

    test('should cancel a scheduled retry on dispose', async () => {
      await stopGatewayAndFailFirstRecovery();
      expect(vi.getTimerCount()).toBe(1);

      gatewayContainerManager.dispose();

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(Dockerode.prototype.listContainers).toHaveBeenCalledOnce();
    });
  });

  test('should not retry setup once the gateway is registered', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();
    vi.mocked(Dockerode.prototype.listContainers).mockClear();

    await gatewayContainerManager.trySetupGateway();

    expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();
  });

  test('should not run setup twice (idempotency)', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const listCallsBefore = vi.mocked(Dockerode.prototype.listContainers).mock.calls.length;

    await gatewayContainerManager.trySetupGateway();

    expect(vi.mocked(Dockerode.prototype.listContainers).mock.calls.length).toBe(listCallsBefore);
  });

  test('should dispose the endpoint and container subscriptions on dispose', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);
    const endpointsSubscription = { dispose: vi.fn() };
    const containersSubscription = { dispose: vi.fn() };
    vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mockReturnValue(endpointsSubscription);
    vi.mocked(containerExtensionAPIMock.onContainersChanged).mockReturnValue(containersSubscription);

    await gatewayContainerManager.init();

    expect(endpointsSubscription.dispose).not.toHaveBeenCalled();
    expect(containersSubscription.dispose).not.toHaveBeenCalled();

    gatewayContainerManager.dispose();

    expect(endpointsSubscription.dispose).toHaveBeenCalledOnce();
    expect(containersSubscription.dispose).toHaveBeenCalledOnce();

    // disposing twice does not dispose the subscriptions again
    gatewayContainerManager.dispose();

    expect(endpointsSubscription.dispose).toHaveBeenCalledOnce();
    expect(containersSubscription.dispose).toHaveBeenCalledOnce();
  });

  test('should not run setup after dispose', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValueOnce([]);

    await gatewayContainerManager.init();

    gatewayContainerManager.dispose();

    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([endpointMock]);

    await gatewayContainerManager.trySetupGateway();

    expect(Dockerode.prototype.listContainers).not.toHaveBeenCalled();
  });

  test('should handle invalid port label gracefully', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setupFollowProgress();

    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValue([
      containerInfo({
        Id: 'gateway-container-123',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('port label is missing or invalid'));
  });

  test('should handle container creation errors gracefully', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.mocked(Dockerode.prototype.createContainer).mockRejectedValue(new Error('port already in use'));

    await gatewayContainerManager.init();

    expect(writeFile).not.toHaveBeenCalledWith(expect.stringMatching(/metadata.json$/), expect.anything(), 'utf-8');
  });

  test('should find container on second endpoint', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });

    const endpoint2: EndpointConnection = {
      path: '/test/path2',
      dockerode: new Dockerode(),
    };

    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([endpointMock, endpoint2]);

    vi.mocked(Dockerode.prototype.listContainers)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        containerInfo({
          Id: 'gateway-on-endpoint2',
          State: 'running',
          Labels: {
            'ai.openkaiden.openshell-podman-gateway': 'true',
            'ai.openkaiden.openshell-podman-gateway.port': '9999',
            'ai.openkaiden.openshell-podman-gateway.hook': 'true',
          },
        }),
      ]);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
    await expectGatewayMetadata('http://localhost:9999');
  });

  test('should stop searching once container is found on first endpoint', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });

    const endpoint2: EndpointConnection = {
      path: '/test/path2',
      dockerode: new Dockerode(),
    };

    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([endpointMock, endpoint2]);

    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValueOnce([
      containerInfo({
        Id: 'gateway-on-endpoint1',
        State: 'running',
        Labels: {
          'ai.openkaiden.openshell-podman-gateway': 'true',
          'ai.openkaiden.openshell-podman-gateway.port': '8888',
          'ai.openkaiden.openshell-podman-gateway.hook': 'true',
        },
      }),
    ]);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(1);
    expect(Dockerode.prototype.createContainer).not.toHaveBeenCalled();
  });

  test('should create on first endpoint when no container found on any endpoint', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    const endpoint2: EndpointConnection = {
      path: '/test/path2',
      dockerode: new Dockerode(),
    };

    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([endpointMock, endpoint2]);

    vi.mocked(Dockerode.prototype.listContainers).mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.listContainers).toHaveBeenCalledTimes(2);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalled();
  });

  test('should generate certs before starting gateway container', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const createCalls = vi.mocked(Dockerode.prototype.createContainer).mock.calls;
    expect(createCalls).toHaveLength(2);

    const certCreateCall = createCalls[0]![0]!;
    expect(certCreateCall.Cmd).toEqual([
      'generate-certs',
      '--server-san',
      '127.0.0.1',
      '--server-san',
      'localhost',
      '--server-san',
      'host.openshell.internal',
      '--output-dir',
      '/kaiden-certs',
    ]);

    const gatewayCreateCall = createCalls[1]![0]!;
    expect(gatewayCreateCall.Labels).toEqual(
      expect.objectContaining({
        'ai.openkaiden.openshell-podman-gateway': 'true',
      }),
    );
  });

  test('should start cert container, wait for exit and remove it', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Cmd: expect.arrayContaining(['generate-certs']),
        HostConfig: expect.not.objectContaining({ AutoRemove: expect.anything() }),
      }),
    );
    expect(Dockerode.Container.prototype.start).toHaveBeenCalled();
    expect(Dockerode.Container.prototype.wait).toHaveBeenCalledWith();
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledOnce();
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
  });

  test('should get exit code when cert container has already exited before wait', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    let exited = false;
    vi.mocked(Dockerode.Container.prototype.start).mockImplementation(async () => {
      exited = true;
    });
    vi.mocked(Dockerode.Container.prototype.wait).mockImplementation(async () => {
      if (!exited) {
        throw new Error('wait registered before the container ran');
      }
      return { StatusCode: 0 };
    });

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(2);
  });

  test('should recreate gateway directory and not bind mount it into cert container', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const gatewayDir = join('/test/storage', 'gateway');
    expect(rm).toHaveBeenCalledWith(gatewayDir, { recursive: true, force: true });
    expect(mkdir).toHaveBeenCalledWith(gatewayDir, { recursive: true });
    // HostConfig is matched exactly: the cert container has no Mounts
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Cmd: expect.arrayContaining(['generate-certs']),
        HostConfig: { SecurityOpt: ['label=disable'] },
      }),
    );
  });

  test('should copy the generated certificates and the admission hook into the gateway container before starting it', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const { cert, gateway } = certAndGatewayContainers();
    const names = new Map([
      [cert, 'cert'],
      [gateway, 'gateway'],
    ]);
    const calls: string[] = [];
    vi.mocked(Dockerode.Container.prototype.getArchive).mockImplementation(async function (this: Dockerode.Container) {
      calls.push(`getArchive:${names.get(this)}`);
      return Readable.from([CERTS_ARCHIVE]);
    });
    vi.mocked(Dockerode.Container.prototype.putArchive).mockImplementation(async function (
      this: Dockerode.Container,
      file: unknown,
    ) {
      calls.push(`putArchive:${names.get(this)}:${String(file)}`);
      return new PassThrough();
    });
    vi.mocked(Dockerode.Container.prototype.start).mockImplementation(async function (this: Dockerode.Container) {
      calls.push(`start:${names.get(this)}`);
    });

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.getArchive).toHaveBeenCalledWith({ path: '/kaiden-certs' });
    expect(Dockerode.Container.prototype.putArchive).toHaveBeenCalledWith(CERTS_ARCHIVE, { path: '/' });
    expect(Dockerode.Container.prototype.putArchive).toHaveBeenCalledWith(HOOK_ARCHIVE, { path: '/' });
    expect(calls).toEqual([
      'start:cert',
      'getArchive:cert',
      'putArchive:gateway:kaiden-certs archive',
      'putArchive:gateway:kaiden-hook archive',
      'start:gateway',
    ]);
    await expectGatewayMetadata(/^http:\/\/localhost:\d+$/);
  });

  test('should remove cert container and not create gateway when certificates cannot be read', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const archiveError = new Error('no such file or directory');
    vi.mocked(Dockerode.Container.prototype.getArchive).mockRejectedValue(archiveError);

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledOnce();
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({
        message: 'failed to read the generated certificates from /kaiden-certs',
        cause: archiveError,
      }),
    );
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should remove the gateway container without starting it when certificates cannot be copied', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const { gateway } = certAndGatewayContainers();
    const copyError = new Error('container storage unavailable');
    vi.mocked(Dockerode.Container.prototype.putArchive).mockRejectedValue(copyError);

    await gatewayContainerManager.init();

    // only the cert container was started
    expect(Dockerode.Container.prototype.start).toHaveBeenCalledOnce();
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledTimes(2);
    expect(vi.mocked(Dockerode.Container.prototype.remove).mock.contexts[1]).toBe(gateway);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({
        message: expect.stringContaining('failed to copy the certificates to /kaiden-certs in gateway container'),
        cause: copyError,
      }),
    );
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should remove cert container and not create gateway when exit code is non-zero', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(Dockerode.Container.prototype.wait).mockResolvedValue({ StatusCode: 1 });

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      expect.objectContaining({ message: 'certificate generation failed with exit code 1' }),
    );
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should remove cert container when start fails', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const startError = new Error('mount failed');
    vi.mocked(Dockerode.Container.prototype.start).mockRejectedValueOnce(startError);

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.wait).not.toHaveBeenCalled();
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledOnce();
    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      startError,
    );
    expect(writeFile).not.toHaveBeenCalledWith(expect.stringContaining('metadata.json'), expect.anything(), 'utf-8');
  });

  test('should remove cert container when wait fails', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const waitError = new Error('connection reset');
    vi.mocked(Dockerode.Container.prototype.wait).mockRejectedValueOnce(waitError);

    await gatewayContainerManager.init();

    expect(Dockerode.Container.prototype.remove).toHaveBeenCalledWith({ force: true });
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      waitError,
    );
  });

  test('should surface start error even if cert container cleanup fails', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    const startError = new Error('mount failed');
    const removeError = new Error('no such container');
    vi.mocked(Dockerode.Container.prototype.start).mockRejectedValueOnce(startError);
    vi.mocked(Dockerode.Container.prototype.remove).mockRejectedValueOnce(removeError);

    await gatewayContainerManager.init();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to remove certificate container'),
      removeError,
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to ensure gateway container'),
      startError,
    );
  });

  test('should still create gateway when cert container removal fails after success', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();
    vi.mocked(Dockerode.Container.prototype.remove).mockRejectedValueOnce(new Error('no such container'));

    await gatewayContainerManager.init();

    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('failed to remove certificate container'),
      expect.any(Error),
    );
  });

  test('should write gateway.toml config file', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('gateway.toml'),
      expect.stringContaining('[openshell.gateway.gateway_jwt]'),
    );
  });

  test('should generate gateway config using the podman compute driver', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('gateway.toml'),
      expect.stringContaining('compute_driver = "podman"'),
    );
  });

  test('should mount gateway directory to /kaiden in gateway container', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const gatewayDir = join('/test/storage', 'gateway');
    expect(Dockerode.prototype.createContainer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        HostConfig: expect.objectContaining({
          Mounts: expect.arrayContaining([
            expect.objectContaining({
              Source: gatewayDir,
              Type: 'bind',
              Target: '/kaiden',
            }),
          ]),
        }),
      }),
    );
  });

  test('should include --config in gateway container Cmd', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const createCalls = vi.mocked(Dockerode.prototype.createContainer).mock.calls;
    const gatewayCreateCall = createCalls[1]![0]!;

    expect(gatewayCreateCall.Cmd).toEqual(expect.arrayContaining(['--config', '/kaiden/gateway.toml']));
  });

  test('should read the gateway JWT keys from the certificates folder of the container', async () => {
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('gateway.toml'),
      expect.stringContaining(
        [
          'signing_key_path = "/kaiden-certs/jwt/signing.pem"',
          'public_key_path = "/kaiden-certs/jwt/public.pem"',
          'kid_path = "/kaiden-certs/jwt/kid"',
        ].join('\n'),
      ),
    );
  });

  test('should pass Windows host path unconverted as /kaiden mount source for the gateway container', async () => {
    extensionContextMock.storagePath = 'C:\\Users\\test\\storage';
    Object.defineProperty(env, 'isWindows', { value: true, configurable: true });
    setupFollowProgress();

    await gatewayContainerManager.init();

    const gatewayDir = join('C:\\Users\\test\\storage', 'gateway');
    const kaidenMount = { Source: gatewayDir, Type: 'bind', Target: '/kaiden' };
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledTimes(2);
    expect(Dockerode.prototype.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        Cmd: expect.arrayContaining(['--config', '/kaiden/gateway.toml']),
        HostConfig: expect.objectContaining({
          Mounts: expect.arrayContaining([kaidenMount]),
        }),
      }),
    );
  });
});

describe('getSystemDriveMountPath', () => {
  test.each([
    { systemDrive: 'C:', expected: '/mnt/c' },
    { systemDrive: 'D:', expected: '/mnt/d' },
    { systemDrive: 'e:', expected: '/mnt/e' },
    { systemDrive: 'F:\\', expected: '/mnt/f' },
  ])('should return $expected when SYSTEMDRIVE is $systemDrive', ({ systemDrive, expected }) => {
    vi.stubEnv('SYSTEMDRIVE', systemDrive);

    expect(gatewayContainerManager.getSystemDriveMountPath()).toBe(expected);
  });

  test.each(['', 'invalid'])('should fall back to /mnt/c when SYSTEMDRIVE is %j', systemDrive => {
    vi.stubEnv('SYSTEMDRIVE', systemDrive);

    expect(gatewayContainerManager.getSystemDriveMountPath()).toBe('/mnt/c');
  });

  test('should fall back to /mnt/c when SYSTEMDRIVE is not set', () => {
    vi.stubEnv('SYSTEMDRIVE', undefined);

    expect(gatewayContainerManager.getSystemDriveMountPath()).toBe('/mnt/c');
  });
});

describe('getOpenshellGatewaysDir', () => {
  test.each([
    {
      branch: 'XDG_CONFIG_HOME',
      xdgConfigHome: '/xdg/config',
      appData: 'C:\\Users\\test\\AppData\\Roaming',
      expectedRoot: '/xdg/config',
    },
    {
      branch: 'APPDATA',
      xdgConfigHome: undefined,
      appData: 'C:\\Users\\test\\AppData\\Roaming',
      expectedRoot: 'C:\\Users\\test\\AppData\\Roaming',
    },
    {
      branch: 'the home directory',
      xdgConfigHome: undefined,
      appData: undefined,
      expectedRoot: join(homedir(), 'AppData', 'Roaming'),
    },
  ])('should resolve the gateways folder from $branch', ({ xdgConfigHome, appData, expectedRoot }) => {
    vi.stubEnv('XDG_CONFIG_HOME', xdgConfigHome);
    vi.stubEnv('APPDATA', appData);

    expect(gatewayContainerManager.getOpenshellGatewaysDir()).toBe(join(expectedRoot, 'openshell', 'gateways'));
  });
});
