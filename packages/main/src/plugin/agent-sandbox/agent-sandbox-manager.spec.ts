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

import { strict as assert } from 'node:assert';
import type { Stats } from 'node:fs';
import { lstat, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { ExecInteractiveSession, OpenShellClient } from '@ai-openshell/sdk';
import type { Agent, AgentWorkspaceConfiguration } from '@openkaiden/api';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentRegistry } from '/@/plugin/agent-registry.js';
import { HostPresetRegistry } from '/@/plugin/agent-sandbox/host-preset-registry.js';
import { SandboxConfigWriter } from '/@/plugin/agent-sandbox/sandbox-config-writer.js';
import { SandboxImageBuilder } from '/@/plugin/agent-sandbox/sandbox-image-builder.js';
import { SandboxMcpCredentials } from '/@/plugin/agent-sandbox/sandbox-mcp-credentials.js';
import type { IPCHandle } from '/@/plugin/api.js';
import { ConfigurationImpl } from '/@/plugin/configuration-impl.js';
import type { Directories } from '/@/plugin/directories.js';
import type { OpenshellGateway } from '/@/plugin/openshell-cli/openshell-gateway.js';
import { GRPC_CALL_TIMEOUT_MS } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { type GatewayPollOptions, OpenshellGatewayPoller } from '/@/plugin/openshell-cli/openshell-gateway-poller.js';
import type { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellPolicyManager } from '/@/plugin/openshell-cli/openshell-policy-manager.js';
import type { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellSdkFileTransfer } from '/@/plugin/openshell-cli/openshell-sdk-file-transfer.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import { ProjectManager } from '/@/plugin/project/project-manager.js';
import type { ProviderRegistry } from '/@/plugin/provider-registry.js';
import type { SecretManager } from '/@/plugin/secret-manager/secret-manager.js';
import type { TaskManager } from '/@/plugin/tasks/task-manager.js';
import type { Task } from '/@/plugin/tasks/tasks.js';
import { AgentSandboxSettings } from '/@api/agent-sandbox/agent-sandbox-settings.js';
import type { AgentSandboxCreateOptions } from '/@api/agent-sandbox-info.js';
import { AgentSandboxValidator } from '/@api/agent-sandbox-validator.js';
import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { IConfigurationRegistry } from '/@api/configuration/models.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';
import {
  ADDON_IMAGES_LABEL,
  AGENT_LABEL,
  decodeWorkspaceLabels,
  MCP_PROVIDERS_LABEL,
  MIN_GATEWAY_VERSION,
  PROFILE_LABEL,
  PROJECT_LABEL,
  SECRET_LABEL,
  TEMPLATE_LABEL,
  WORKSPACE_LABEL,
} from '/@api/openshell-gateway-info.js';
import type { TaskState, TaskStatus } from '/@api/taskInfo.js';

import { AgentSandboxManager, encodeWorkspaceLabels } from './agent-sandbox-manager.js';

vi.mock(import('node:fs/promises'));
vi.mock(import('node:os'));
vi.mock(import('js-yaml'));
vi.mock(import('yaml'));
vi.mock(import('/@/plugin/agent-sandbox/host-preset-registry.js'));
vi.mock(import('/@/plugin/agent-sandbox/sandbox-config-writer.js'));
vi.mock(import('/@/plugin/agent-sandbox/sandbox-image-builder.js'));
vi.mock(import('/@/plugin/agent-sandbox/sandbox-mcp-credentials.js'));
vi.mock(import('/@/plugin/configuration-impl.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-gateway-poller.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-policy-manager.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-sdk-file-transfer.js'));
vi.mock(import('/@/plugin/project/project-manager.js'));

const TEST_SHELL_COMMAND = ['/test/shell'];

const openshellNetworkPolicy = new OpenshellNetworkPolicy();
const openshellPolicyManager = new OpenshellPolicyManager({} as never);

const TEST_SDK_REFS: {
  id: string;
  name: string;
  phase: string;
  labels: Record<string, string>;
  resourceVersion: string;
}[] = [
  {
    id: 'ws-1',
    name: 'test-sandbox-1',
    phase: 'ready',
    labels: { [WORKSPACE_LABEL]: Buffer.from('/tmp/ws1').toString('base64url') },
    resourceVersion: '1',
  },
  {
    id: 'ws-2',
    name: 'test-sandbox-2',
    phase: 'ready',
    labels: {},
    resourceVersion: '2',
  },
];

const TEST_GATEWAY: GatewayInfo = {
  canStop: false,
  canStart: false,
  name: 'kaiden',
  endpoint: 'http://localhost:10080',
};
const ADDITIONAL_GATEWAY: GatewayInfo = {
  canStop: false,
  canStart: false,
  name: 'kaiden-test',
  endpoint: 'http://localhost:10080',
};

function mockSdkListSandboxes(
  refs: {
    id: string;
    name: string;
    phase: string;
    labels: Record<string, string>;
    resourceVersion: string;
  }[] = TEST_SDK_REFS,
): void {
  const gateways: GatewayInfo[] = [TEST_GATEWAY, ADDITIONAL_GATEWAY];
  vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue(gateways);
  vi.mocked(openshellSdkClientManager.getClient).mockImplementation(gatewayName => {
    return gatewayName === TEST_GATEWAY.name
      ? Promise.resolve({
          sandbox: {
            ...sdkSandbox,
            list: vi.fn().mockReturnValue({
              all: vi.fn().mockResolvedValue(refs),
            }),
          },
        } as unknown as OpenShellClient)
      : Promise.resolve({
          sandbox: {
            ...sdkSandbox,
            list: vi.fn().mockReturnValue({
              all: vi.fn().mockResolvedValue([]),
            }),
          },
        } as unknown as OpenShellClient);
  });
}

class TestAgentSandboxManager extends AgentSandboxManager {
  override getWorkspaceAddonImages(agent: Agent, selected?: string[]): string[] {
    return super.getWorkspaceAddonImages(agent, selected);
  }
}

let manager: TestAgentSandboxManager;

const apiSender: ApiSenderType = {
  send: vi.fn(),
  receive: vi.fn(),
};
const ipcHandle: IPCHandle = vi.fn();
const openshellSdkFileTransfer: OpenshellSdkFileTransfer = Object.create(OpenshellSdkFileTransfer.prototype);
const sandboxImageBuilder: SandboxImageBuilder = Object.create(SandboxImageBuilder.prototype);
const preferences: ConfigurationImpl = Object.create(ConfigurationImpl.prototype);
const sdkSandbox = {
  create: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
  waitDeleted: vi.fn(),
  waitReady: vi.fn(),
  execInteractive: vi.fn(),
};
const openshellSdkClientManager = {
  getClient: vi.fn().mockResolvedValue({ sandbox: sdkSandbox }),
  invalidate: vi.fn(),
} as unknown as OpenshellSdkClientManager;

const agentRegistry = {
  getAgentRegistration: vi.fn(),
  getAgent: vi.fn(),
  getAddonImages: vi.fn(),
  supportsAddons: vi.fn(),
} as unknown as AgentRegistry;

const mockTask = {
  id: 'task-1',
  name: 'mock-task',
  started: Date.now(),
  state: '',
  status: '',
  error: '',
  cancellable: false,
  dispose: vi.fn(),
  onUpdate: vi.fn(),
} as unknown as Task;
const taskManager = {
  createTask: vi.fn().mockReturnValue(mockTask),
} as unknown as TaskManager;

const webContents = {
  send: vi.fn(),
  receive: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  isDestroyed: vi.fn().mockReturnValue(false),
} as unknown as WebContents;

const configurationRegistry = {
  registerConfigurations: vi.fn(),
  getConfiguration: vi.fn().mockReturnValue({
    get: vi.fn().mockReturnValue(undefined),
  }),
  getConfigurationProperties: vi.fn().mockReturnValue({}),
} as unknown as IConfigurationRegistry;

const providerRegistry = {
  getInferenceConnectionCredentials: vi.fn(),
  getProvider: vi.fn(),
} as unknown as ProviderRegistry;

let gatewayStartCallback: (() => void) | undefined;
let gatewayInitFailedCallback: ((message: string) => void) | undefined;
let gatewayStateUpdateCallback: (() => void) | undefined;

const openshellGateway = {
  createLocalGateway: vi.fn(),
  getDefaultLocalGatewayDriver: vi.fn(),
  stopManagedGateway: vi.fn(),
  startManagedGateway: vi.fn(),
  deleteManagedGateway: vi.fn(),
  supportsMounts: vi.fn(),
  onDidGatewayStart: vi.fn((cb: () => void) => {
    gatewayStartCallback = cb;
    return { dispose: vi.fn() };
  }),
  onDidGatewayInitFailed: vi.fn((cb: (message: string) => void) => {
    gatewayInitFailedCallback = cb;
    return { dispose: vi.fn() };
  }),
} as unknown as OpenshellGateway;

const openshellGatewayStateManager = {
  listGateways: vi.fn(),
  refresh: vi.fn(),
  whenReady: vi.fn(),
  onDidUpdateGateways: vi.fn((cb: () => void) => {
    gatewayStateUpdateCallback = cb;
    return { dispose: vi.fn() };
  }),
} as unknown as OpenshellGatewayStateManager;

const secretManager = {
  create: vi.fn(),
  remove: vi.fn(),
  removeProfile: vi.fn(),
  init: vi.fn(),
  ensureSecretForSandbox: vi.fn(),
  getConnectionProperties: vi.fn(),
} as unknown as SecretManager;

const directories = {
  getAgentWorkspacesConfigDirectory: vi.fn().mockReturnValue('/mock/data/agent-workspaces'),
} as unknown as Directories;

function mockEnoent(): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error('ENOENT');
  err.code = 'ENOENT';
  return err;
}

function getCreateLocalGatewayHandler(): (listener: unknown, options: unknown) => Promise<GatewayInfo[]> {
  return vi.mocked(ipcHandle).mock.calls.find(call => call[0] === 'agent-sandbox:createLocalGateway')![1] as (
    listener: unknown,
    options: unknown,
  ) => Promise<GatewayInfo[]>;
}

function getSandboxUploads(): Array<{ local: string; remote: string }> {
  return vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mock.calls.map(([, local, remote]) => ({ local, remote }));
}

const sandboxMcpCredentials: SandboxMcpCredentials = Object.create(SandboxMcpCredentials.prototype);
const projectManager: ProjectManager = Object.create(ProjectManager.prototype);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(sandboxMcpCredentials.create).mockResolvedValue([]);
  vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue({ sandbox: sdkSandbox } as never);
  sdkSandbox.list.mockReturnValue({ all: vi.fn().mockResolvedValue([]) });
  sdkSandbox.waitReady.mockResolvedValue({ id: 'ws-created', name: 'my-sandbox' });
  sdkSandbox.execInteractive.mockImplementation(async () => createMockExecSession().session);
  vi.mocked(taskManager.createTask).mockReturnValue(mockTask);
  mockTask.state = '' as TaskState;
  mockTask.status = '' as TaskStatus;
  mockTask.error = '';
  vi.mocked(writeFile).mockResolvedValue(undefined);
  vi.mocked(rm).mockResolvedValue(undefined);
  vi.mocked(openshellGatewayStateManager.refresh).mockResolvedValue(undefined);
  vi.mocked(openshellGatewayStateManager.whenReady).mockResolvedValue(undefined);
  vi.mocked(openshellGateway.supportsMounts).mockResolvedValue(false);
  vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
    {
      canStop: false,
      canStart: false,
      name: 'kaiden',
      endpoint: 'http://127.0.0.1:17670',
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
  ]);
  vi.mocked(readFile).mockResolvedValue('{}');
  vi.mocked(realpath).mockImplementation(async (p: unknown) => p as string);
  vi.mocked(configurationRegistry.getConfiguration).mockReturnValue({
    get: vi.fn().mockReturnValue(undefined),
  } as unknown as ReturnType<IConfigurationRegistry['getConfiguration']>);
  vi.mocked(configurationRegistry.getConfigurationProperties).mockReturnValue({});
  vi.mocked(directories.getAgentWorkspacesConfigDirectory).mockReturnValue('/mock/data/agent-workspaces');
  vi.mocked(lstat).mockImplementation(async path => {
    const value = String(path);
    const isDirectory =
      value === '/tmp/my-project' ||
      value.endsWith('shared-lib') ||
      value.endsWith('skills/github') ||
      value.endsWith('skills\\github') ||
      value.endsWith('skills/kubernetes') ||
      value.endsWith('skills\\kubernetes');
    return {
      isDirectory: () => isDirectory,
      isFile: () => !isDirectory,
      isSymbolicLink: () => false,
    } as Stats;
  });
  vi.mocked(homedir).mockReturnValue('/home/testuser');
  vi.mocked(tmpdir).mockReturnValue('/tmp');
  gatewayStartCallback = undefined;
  gatewayInitFailedCallback = undefined;
  gatewayStateUpdateCallback = undefined;
  vi.mocked(OpenshellGatewayPoller.prototype.watch).mockReturnValue({ dispose: vi.fn() });
  vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({});
  manager = new TestAgentSandboxManager(
    apiSender,
    ipcHandle,
    taskManager,
    webContents,
    configurationRegistry,
    providerRegistry,
    secretManager,
    openshellSdkClientManager,
    openshellSdkFileTransfer,
    agentRegistry,
    openshellGateway,
    openshellGatewayStateManager,
    directories,
    openshellPolicyManager,
    openshellNetworkPolicy,
    TEST_SHELL_COMMAND,
    new OpenshellGatewayPoller(openshellGatewayStateManager),
    new SandboxConfigWriter(HostPresetRegistry.prototype),
    new AgentSandboxValidator(),
    sandboxMcpCredentials,
    projectManager,
    sandboxImageBuilder,
  );
  manager.init();
});

describe('init', () => {
  test('registers IPC handler for checkConfigExists', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:checkConfigExists', expect.any(Function));
  });

  test('registers IPC handler for create', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:create', expect.any(Function));
  });

  test('registers IPC handler for remove', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:remove', expect.any(Function));
  });

  test('registers IPC handler for getConfiguration', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:getConfiguration', expect.any(Function));
  });

  test('registers IPC handler for updateConfiguration', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:updateConfiguration', expect.any(Function));
  });

  test('registers IPC handler for listOpenshellGateways', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:listOpenshellGateways', expect.any(Function));
  });

  test('registers IPC handler for stopOpenshellGateway', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:stopOpenshellGateway', expect.any(Function));
  });

  test('registers IPC handler for startOpenshellGateway', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:startOpenshellGateway', expect.any(Function));
  });

  test('registers IPC handler for deleteOpenshellGateway', () => {
    expect(ipcHandle).toHaveBeenCalledWith('agent-sandbox:deleteOpenshellGateway', expect.any(Function));
  });

  test('returns the default local gateway driver from the gateway service', async () => {
    vi.mocked(openshellGateway.getDefaultLocalGatewayDriver).mockReturnValue('vm');
    const handler = vi
      .mocked(ipcHandle)
      .mock.calls.find(([channel]) => channel === 'agent-sandbox:getDefaultLocalGatewayDriver')?.[1];
    assert(handler);
    const event: IpcMainInvokeEvent = {
      sender: webContents,
      senderFrame: webContents.mainFrame,
      processId: 1,
      frameId: 1,
      type: 'frame',
      defaultPrevented: false,
      preventDefault: vi.fn(),
    };

    await expect(handler(event)).resolves.toBe('vm');
  });

  test('refreshes gateway state before returning a newly created gateway', async () => {
    const createdGateway = {
      canStop: false,
      canStart: false,
      name: 'local-dev',
      endpoint: 'https://127.0.0.1:17675',
    } as GatewayInfo;
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([createdGateway]);
    const options = {
      name: 'local-dev',
      bindAddress: '127.0.0.1',
      port: 17675,
      driver: 'podman',
    };

    await expect(getCreateLocalGatewayHandler()({}, options)).resolves.toEqual([createdGateway]);

    expect(openshellGateway.createLocalGateway).toHaveBeenCalledWith(options);
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(taskManager.createTask).toHaveBeenCalledWith({ title: 'Creating local gateway "local-dev"' });
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
    expect(vi.mocked(openshellGatewayStateManager.refresh).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(openshellGatewayStateManager.listGateways).mock.invocationCallOrder[0]!,
    );
  });

  test('reports task failure when local gateway creation fails', async () => {
    vi.mocked(openshellGateway.createLocalGateway).mockRejectedValue(new Error('creation failed'));

    await expect(getCreateLocalGatewayHandler()({}, { name: 'local-dev' })).rejects.toThrow('creation failed');

    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toBe('Failed to create local gateway: creation failed');
    expect(mockTask.state).toBe('completed');
    expect(openshellGatewayStateManager.refresh).not.toHaveBeenCalled();
  });

  test('registers defaultBaseImage configuration', () => {
    expect(configurationRegistry.registerConfigurations).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'preferences.agentWorkspace',
        properties: expect.objectContaining({
          'agentWorkspace.defaultBaseImage': expect.objectContaining({
            type: 'string',
            default: expect.stringMatching(
              /^registry\.access\.redhat\.com\/ubi10\/ubi:10\.\d+-\d+@sha256:[0-9a-f]{64}$/,
            ),
          }),
        }),
      }),
    ]);
  });

  test('subscribes to gateway start event', () => {
    expect(openshellGateway.onDidGatewayStart).toHaveBeenCalled();
  });

  test('refreshes gateway state and sends a sandbox update when gateway starts', () => {
    gatewayStartCallback!();
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalled();
    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('subscribes to gateway init failed event', () => {
    expect(openshellGateway.onDidGatewayInitFailed).toHaveBeenCalled();
  });

  test('refreshes gateway state when gateway init fails', () => {
    gatewayInitFailedCallback!('Socket not found');
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalled();
  });

  test('sends gateway update event when monitored gateway state changes', () => {
    gatewayStateUpdateCallback!();
    expect(apiSender.send).toHaveBeenCalledWith('agent-gateway-update');
  });
});

describe('sandbox polling', () => {
  function watchedSandboxes(): GatewayPollOptions<unknown> {
    const [options] = vi.mocked(OpenshellGatewayPoller.prototype.watch).mock.calls[0] ?? [];
    assert(options);
    return options;
  }

  test('watches sandboxes on the gateway poll', () => {
    expect(OpenshellGatewayPoller.prototype.watch).toHaveBeenCalledWith(
      expect.objectContaining({ label: 'sandboxes' }),
    );
  });

  test('lists the sandboxes of the polled gateway', async () => {
    mockSdkListSandboxes();

    const sandboxes = await watchedSandboxes().list(TEST_GATEWAY);

    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith(TEST_GATEWAY.name);
    expect(sandboxes).toEqual(TEST_SDK_REFS.map(ref => expect.objectContaining({ name: ref.name })));
  });

  test('serializes only what the list displays', async () => {
    const { list, serialize } = watchedSandboxes();
    mockSdkListSandboxes();
    const initial = serialize(await list(TEST_GATEWAY));

    mockSdkListSandboxes(TEST_SDK_REFS.map(ref => ({ ...ref, resourceVersion: `${ref.resourceVersion}0` })));
    expect(serialize(await list(TEST_GATEWAY))).toBe(initial);

    mockSdkListSandboxes([]);
    expect(serialize(await list(TEST_GATEWAY))).not.toBe(initial);
  });

  test('sends a sandbox update when the sandboxes changed', () => {
    watchedSandboxes().onChange();

    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('stops watching sandboxes when disposed', () => {
    const [subscription] = vi.mocked(OpenshellGatewayPoller.prototype.watch).mock.results;
    assert(subscription?.type === 'return');

    manager.dispose();

    expect(subscription.value.dispose).toHaveBeenCalledOnce();
  });
});

test('rejects with a descriptive error when model is missing at runtime', async () => {
  const options = { sourcePath: '/tmp/p', agent: 'claude' } as AgentSandboxCreateOptions;
  await expect(manager.create(options)).rejects.toThrow(/model is required to create a sandbox/);
});

describe('create – OpenShell mode', () => {
  const defaultOptions: AgentSandboxCreateOptions = {
    sourcePath: '/tmp/my-project',
    agent: 'claude',
    name: 'my-sandbox',
    model: 'ramalama::granite-4.6::',
    gateway: 'kaiden',
  };

  const mockAgent: Agent = {
    id: 'claude',
    name: 'Claude Code',
    description: 'Test agent',
    command: 'claude',
    configurationFiles: [],
    destinationSkillsFolder: '${HOME}/.claude/skills',
    async preWorkspaceStart(): Promise<void> {},
  };

  beforeEach(() => {
    vi.mocked(sdkSandbox.create).mockResolvedValue(undefined);
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue(mockAgent);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
  });

  test.each([
    'my-sandbox',
    'My-Sandbox',
  ])('refuses the name of the existing sandbox %s before creating anything', async existing => {
    sdkSandbox.list.mockReturnValue({ all: vi.fn().mockResolvedValue([{ ...TEST_SDK_REFS[0], name: existing }]) });

    await expect(manager.create(defaultOptions)).rejects.toThrow(
      'a sandbox named "my-sandbox" already exists on gateway "kaiden"',
    );

    expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
    expect(sdkSandbox.create).not.toHaveBeenCalled();
    expect(secretManager.remove).not.toHaveBeenCalled();
    expect(sandboxMcpCredentials.create).not.toHaveBeenCalled();
    expect(sandboxMcpCredentials.remove).not.toHaveBeenCalled();
  });

  test('does not remove the config of an existing sandbox when replaceConfig is set', async () => {
    sdkSandbox.list.mockReturnValue({ all: vi.fn().mockResolvedValue([{ ...TEST_SDK_REFS[0], name: 'my-sandbox' }]) });

    await expect(manager.create({ ...defaultOptions, replaceConfig: true })).rejects.toThrow(
      'a sandbox named "my-sandbox" already exists on gateway "kaiden"',
    );

    expect(SandboxConfigWriter.prototype.removeConfig).not.toHaveBeenCalled();
  });

  test('reports the gateway when existing sandboxes cannot be listed', async () => {
    sdkSandbox.list.mockReturnValue({ all: vi.fn().mockRejectedValue(new Error('connection reset')) });

    await expect(manager.create(defaultOptions)).rejects.toThrow(
      'unable to check existing sandboxes on gateway "kaiden": connection reset',
    );

    expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('calls sdkSandbox.create with gateway, name, providers, sandbox label, and agent label', async () => {
    const options = { ...defaultOptions, secrets: ['my-secret'] };
    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'my-sandbox',
        providers: ['my-secret'],
        labels: { gateway: 'kaiden', ...encodeWorkspaceLabels('/tmp/my-project'), [AGENT_LABEL]: 'claude' },
      }),
    );
    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith('kaiden');
    expect(sdkSandbox.waitReady).toHaveBeenCalledWith('my-sandbox', 300);
    expect(vi.mocked(sdkSandbox.create).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(apiSender.send).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(apiSender.send).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(sdkSandbox.waitReady).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(sdkSandbox.waitReady).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mock.invocationCallOrder[0]!,
    );
  });

  test('attaches the providers of remote MCP servers and resolves their placeholders before uploading', async () => {
    const url = 'https://mcp.example.com/mcp';
    const credential = { url, provider: 'mcp-my-sandbox-0', envVar: 'MCP_TOKEN_0', marker: 'marker-0' };
    vi.mocked(sandboxMcpCredentials.create).mockResolvedValue([credential]);
    const servers = [{ name: 'github', url }];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      mcp: { servers: [{ name: 'github', url }] },
    });
    const preWorkspaceStart = vi.fn();
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({ ...mockAgent, preWorkspaceStart });

    await manager.create({ ...defaultOptions, secrets: ['my-secret'], mcp: { servers } });

    expect(sandboxMcpCredentials.create).toHaveBeenCalledWith('kaiden', 'my-sandbox', servers);
    // the agent configuration is generated with the marker, never with the token
    expect(preWorkspaceStart).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: { mcp: { servers: [{ name: 'github', url, headers: { Authorization: 'Bearer marker-0' } }] } },
      }),
    );
    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: ['my-secret', 'mcp-my-sandbox-0'],
        labels: expect.objectContaining(encodeWorkspaceLabels('mcp-my-sandbox-0', MCP_PROVIDERS_LABEL)),
      }),
    );
    expect(sandboxMcpCredentials.resolve).toHaveBeenCalledWith('kaiden', 'my-sandbox', [credential], []);
    const [readyOrder] = vi.mocked(sdkSandbox.waitReady).mock.invocationCallOrder;
    const [resolveOrder] = vi.mocked(sandboxMcpCredentials.resolve).mock.invocationCallOrder;
    const [uploadOrder] = vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mock.invocationCallOrder;
    assert(readyOrder !== undefined && resolveOrder !== undefined && uploadOrder !== undefined);
    expect(readyOrder).toBeLessThan(resolveOrder);
    expect(resolveOrder).toBeLessThan(uploadOrder);
  });

  test('gives no host credential to the MCP servers of the project sandbox.json that the user did not select', async () => {
    const servers = [{ name: 'github', url: 'https://mcp.example.com/mcp' }];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mcp: { servers } });
    const preWorkspaceStart = vi.fn();
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({ ...mockAgent, preWorkspaceStart });

    await manager.create({ ...defaultOptions, secrets: ['my-secret'] });

    expect(sandboxMcpCredentials.create).toHaveBeenCalledWith('kaiden', 'my-sandbox', []);
    expect(preWorkspaceStart).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: { mcp: { servers: [{ name: 'github', url: 'https://mcp.example.com/mcp' }] } },
      }),
    );
    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: ['my-secret'],
        labels: expect.not.objectContaining({ [MCP_PROVIDERS_LABEL]: expect.anything() }),
      }),
    );
  });

  test('replaces an Authorization header configured for the workspace by the marker of the host credential', async () => {
    const url = 'https://mcp.example.com/mcp';
    vi.mocked(sandboxMcpCredentials.create).mockResolvedValue([
      { url, provider: 'mcp-my-sandbox-0', envVar: 'MCP_TOKEN_0', marker: 'marker-0' },
    ]);
    const servers = [{ name: 'github', url, headers: { authorization: 'Bearer raw-token', 'X-Other': 'kept' } }];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      mcp: { servers: structuredClone(servers) },
    });
    const preWorkspaceStart = vi.fn();
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({ ...mockAgent, preWorkspaceStart });

    await manager.create({ ...defaultOptions, mcp: { servers } });

    expect(preWorkspaceStart).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: {
          mcp: { servers: [{ name: 'github', url, headers: { 'X-Other': 'kept', Authorization: 'Bearer marker-0' } }] },
        },
      }),
    );
  });

  test('removes the providers of remote MCP servers when creation fails', async () => {
    vi.mocked(sandboxMcpCredentials.create).mockResolvedValue([
      { url: 'https://mcp.example.com/mcp', provider: 'mcp-my-sandbox-0', envVar: 'MCP_TOKEN_0', marker: 'marker-0' },
    ]);
    vi.mocked(sdkSandbox.waitReady).mockRejectedValue(new Error('timed out'));

    await expect(manager.create(defaultOptions)).rejects.toThrow('timed out');

    expect(sandboxMcpCredentials.remove).toHaveBeenCalledWith('kaiden', ['mcp-my-sandbox-0']);
  });

  test('deletes the model secret when the credentials of remote MCP servers cannot be created', async () => {
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({ secretName: 'my-sandbox-secret' });
    vi.mocked(sandboxMcpCredentials.create).mockRejectedValue(new Error('profile refused'));

    await expect(manager.create(defaultOptions)).rejects.toThrow('profile refused');

    expect(secretManager.remove).toHaveBeenCalledWith('my-sandbox-secret', 'kaiden');
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test.each([
    ['short id', 'my-template'],
    ['id with spaces and unicode', 'My Café Template'],
    ['id longer than the label value limit', 'A very long template name that exceeds the sixty-three character limit'],
  ])('stores the project id as an encoded project label (%s)', async (_label, template) => {
    await manager.create({ ...defaultOptions, template });

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          gateway: 'kaiden',
          ...encodeWorkspaceLabels('/tmp/my-project'),
          [AGENT_LABEL]: 'claude',
          ...encodeWorkspaceLabels(template, TEMPLATE_LABEL),
        },
      }),
    );
  });

  describe('with a project', () => {
    beforeEach(() => {
      vi.mocked(projectManager.get).mockReturnValue({ name: 'api', displayName: 'My API', path: '/code/api' });
      vi.mocked(stat, { partial: true }).mockResolvedValue({ isDirectory: () => true });
    });

    test.each([undefined, '/tmp/my-project'])('uses the project folder when sourcePath is %s', async sourcePath => {
      await manager.create({ ...defaultOptions, sourcePath, project: 'api' });

      expect(projectManager.get).toHaveBeenCalledWith('api');
      expect(sdkSandbox.create).toHaveBeenCalledWith(
        expect.objectContaining({
          labels: {
            gateway: 'kaiden',
            ...encodeWorkspaceLabels('/code/api'),
            [AGENT_LABEL]: 'claude',
            ...encodeWorkspaceLabels('api', PROJECT_LABEL),
          },
        }),
      );
      expect(getSandboxUploads()).toContainEqual({ local: '/code/api', remote: '.' });
    });

    test('rejects an unknown project before creating secrets or the sandbox', async () => {
      vi.mocked(projectManager.get).mockImplementation(() => {
        throw new Error('Project "unknown" not found');
      });

      await expect(manager.create({ ...defaultOptions, project: 'unknown' })).rejects.toThrow(
        'Project "unknown" not found',
      );

      expect(mockTask.status).toBe('failure');
      expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
      expect(sdkSandbox.create).not.toHaveBeenCalled();
    });

    test.each([
      { reason: 'is missing', mockStat: (): unknown => vi.mocked(stat).mockRejectedValue(mockEnoent()) },
      {
        reason: 'is now a file',
        mockStat: (): unknown => vi.mocked(stat, { partial: true }).mockResolvedValue({ isDirectory: () => false }),
      },
    ])('rejects a project whose folder $reason, without creating it', async ({ mockStat }) => {
      mockStat();

      await expect(manager.create({ ...defaultOptions, project: 'api' })).rejects.toThrow(
        /^The folder of project "api" is not available$/,
      );

      expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).not.toHaveBeenCalled();
      expect(sdkSandbox.create).not.toHaveBeenCalled();
    });
  });

  test('stores the agent and selected addon images, without duplicates, as an encoded addon images label', async () => {
    const agent: Agent = { ...mockAgent, addonIds: 'kaiden.claude' };
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue(agent);
    vi.mocked(agentRegistry.getAddonImages).mockReturnValue(['quay.io/openkaiden/claude:1']);
    vi.mocked(agentRegistry.supportsAddons).mockReturnValue(true);
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ image: 'my-project:1' });
    vi.mocked(sandboxImageBuilder.getRuntime).mockResolvedValue('podman');
    vi.mocked(sandboxImageBuilder.build).mockResolvedValue({ image: 'localhost/kaiden-sandbox:1' });

    await manager.create({
      ...defaultOptions,
      addonImages: ['ghcr.io/openkaiden/git:2', 'quay.io/openkaiden/claude:1'],
    });

    expect(agentRegistry.getAddonImages).toHaveBeenCalledWith(agent);
    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          gateway: 'kaiden',
          ...encodeWorkspaceLabels('/tmp/my-project'),
          [AGENT_LABEL]: 'claude',
          ...encodeWorkspaceLabels('quay.io/openkaiden/claude:1,ghcr.io/openkaiden/git:2', ADDON_IMAGES_LABEL),
        },
      }),
    );
  });

  test('rejects an invalid addon image before creating secrets or the sandbox', async () => {
    await expect(manager.create({ ...defaultOptions, addonImages: ['git, evil'] })).rejects.toThrow(
      'Addon image "git, evil" is not a valid OCI image reference',
    );

    expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
    expect(secretManager.create).not.toHaveBeenCalled();
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('rejects an unreachable gateway before creating a sandbox', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
      {
        canStop: false,
        canStart: false,
        name: 'kaiden',
        endpoint: 'http://127.0.0.1:17670',
        gatewayState: { reachable: false, health: 'unknown', compatible: true },
      },
    ]);

    await expect(manager.create(defaultOptions)).rejects.toThrow('gateway "kaiden" is unreachable');

    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('rejects a gateway below the minimum required version', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
      {
        name: 'kaiden',
        endpoint: 'http://127.0.0.1:17670',
        canStop: false,
        canStart: false,
        version: '0.0.100',
        gatewayState: { reachable: true, health: 'healthy', compatible: false },
      },
    ]);

    await expect(manager.create(defaultOptions)).rejects.toThrow(
      `gateway "kaiden" (version 0.0.100) does not meet the minimum required version ${MIN_GATEWAY_VERSION}`,
    );

    expect(openshellSdkClientManager.getClient).not.toHaveBeenCalled();
  });

  test('rejects a gateway that does not report a version', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
      {
        name: 'kaiden',
        endpoint: 'http://127.0.0.1:17670',
        canStop: false,
        canStart: false,
        gatewayState: { reachable: true, health: 'healthy', compatible: false },
      },
    ]);

    await expect(manager.create(defaultOptions)).rejects.toThrow(
      `gateway "kaiden" does not meet the minimum required version ${MIN_GATEWAY_VERSION}`,
    );

    expect(openshellSdkClientManager.getClient).not.toHaveBeenCalled();
  });

  test('waits for the gateway cache before checking reachability', async () => {
    let resolveReady: () => void;
    vi.mocked(openshellGatewayStateManager.whenReady).mockReturnValue(
      new Promise(resolve => {
        resolveReady = resolve;
      }),
    );

    const createPromise = manager.create(defaultOptions);
    await Promise.resolve();
    expect(openshellGatewayStateManager.listGateways).not.toHaveBeenCalled();

    resolveReady!();
    await createPromise;
    expect(openshellGatewayStateManager.listGateways).toHaveBeenCalledOnce();
  });

  test('returns { id: sandboxName }', async () => {
    const result = await manager.create(defaultOptions);

    expect(result).toEqual({ id: 'my-sandbox' });
  });

  test('derives sandbox name from sourcePath basename when name is omitted', async () => {
    const options: AgentSandboxCreateOptions = {
      sourcePath: '/tmp/my-project',
      agent: 'claude',
      model: 'ramalama::granite-4::',
      gateway: 'kaiden',
    };
    const result = await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'my-project' }));
    expect(result).toEqual({ id: 'my-project' });
  });

  test('secret and profile are rolled back if create errors', async () => {
    const options: AgentSandboxCreateOptions = {
      sourcePath: '/tmp/my-project',
      agent: 'claude',
      model: 'ramalama::granite-4::',
      gateway: 'kaiden',
    };
    vi.mocked(sdkSandbox.create).mockRejectedValue(new Error('Gateway error'));
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({
      secretName: 'secret',
      clonedProfile: 'profile',
    });
    await expect(manager.create(options)).rejects.toThrow(/Gateway error/);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'my-project' }));
    expect(secretManager.remove).toHaveBeenCalledWith('secret', 'kaiden');
    expect(secretManager.removeProfile).toHaveBeenCalledWith('profile', 'kaiden');
  });

  test('rejects sandbox names longer than the hostname limit', async () => {
    const options: AgentSandboxCreateOptions = {
      ...defaultOptions,
      name: 'a'.repeat(20),
    };

    await expect(manager.create(options)).rejects.toThrow(/must not exceed 19 characters/);
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('rejects basename-derived names longer than the hostname limit', async () => {
    const longBasename = 'a'.repeat(20);
    const options: AgentSandboxCreateOptions = {
      sourcePath: `/tmp/${longBasename}`,
      agent: 'claude',
      model: 'ramalama::granite-4::',
      gateway: 'kaiden',
    };

    await expect(manager.create(options)).rejects.toThrow(/must not exceed 19 characters/);
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('passes agent baseImage as image option to SDK create', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      baseImage: 'registry.example.com/agent-base:v1',
    });

    await manager.create(defaultOptions);

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'registry.example.com/agent-base:v1',
      }),
    );
  });

  test('resolves tilde in sourcePath to home directory', async () => {
    vi.mocked(lstat).mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    } as Stats);
    const options: AgentSandboxCreateOptions = {
      ...defaultOptions,
      sourcePath: '~/my-project',
    };
    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining(encodeWorkspaceLabels(join(homedir(), 'my-project'))),
      }),
    );
    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([{ local: join(homedir(), 'my-project'), remote: '.' }]),
    );
  });

  test('resolves symlinks in sourcePath via realpath', async () => {
    vi.mocked(realpath).mockImplementation(async (p: unknown) => {
      if (String(p) === '/tmp/symlinked-project') return '/real/path/project' as never;
      return p as string;
    });
    vi.mocked(lstat).mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    } as Stats);
    const options: AgentSandboxCreateOptions = {
      ...defaultOptions,
      sourcePath: '/tmp/symlinked-project',
    };
    await manager.create(options);

    expect(getSandboxUploads()).toEqual(expect.arrayContaining([{ local: '/real/path/project', remote: '.' }]));
  });

  test('resolves symlinks in mount host paths via realpath', async () => {
    vi.mocked(realpath).mockImplementation(async (p: unknown) => {
      if (String(p) === resolve(homedir(), 'linked-dir')) return '/real/linked-dir' as never;
      return p as string;
    });
    vi.mocked(lstat).mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    } as Stats);
    const mounts = [{ host: '$HOME/linked-dir', target: '$HOME/linked-dir', ro: false }];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
    await manager.create({
      ...defaultOptions,
      mounts,
    });

    expect(getSandboxUploads()).toEqual(expect.arrayContaining([{ local: '/real/linked-dir', remote: '~' }]));
  });

  test('uses user-specified image over agent baseImage when provided', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      baseImage: 'registry.example.com/agent-base:v1',
    });

    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      image: 'custom-registry.io/my-image:latest',
    });
    await manager.create({ ...defaultOptions, image: 'custom-registry.io/my-image:latest' });

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'custom-registry.io/my-image:latest',
      }),
    );
  });

  test('falls back to agent baseImage when image option is undefined', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      baseImage: 'registry.example.com/agent-base:v1',
    });

    await manager.create({ ...defaultOptions, image: undefined });

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        image: 'registry.example.com/agent-base:v1',
      }),
    );
  });

  test('persists user-specified image in sandbox.json and uses it for sandbox', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      baseImage: 'registry.example.com/agent-base:v1',
    });
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      image: 'custom-registry.io/my-image:latest',
    });

    await manager.create({ ...defaultOptions, image: 'custom-registry.io/my-image:latest' });

    expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ image: 'custom-registry.io/my-image:latest' }),
      undefined,
    );
    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({ image: 'custom-registry.io/my-image:latest' }),
    );
  });

  test('falls back to agent baseImage for sandbox when no user image', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      baseImage: 'registry.example.com/agent-base:v1',
    });

    await manager.create({ ...defaultOptions, image: undefined });

    expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ image: undefined }),
      undefined,
    );
    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({ image: 'registry.example.com/agent-base:v1' }),
    );
  });

  describe('agent provided as an addon', () => {
    const agentAddon = 'quay.io/openkaiden/claude:1';
    const selectedAddon = 'ghcr.io/openkaiden/git:2';
    const defaultBaseImage = 'registry.example.com/base:10';
    const builtImage = 'localhost/kaiden-sandbox:0123456789abcdef';
    // the legacy base image is set to check that it is ignored
    const addonAgent: Agent = {
      ...mockAgent,
      baseImage: 'registry.example.com/agent-base:v1',
      addonIds: 'kaiden.claude',
    };
    const vmGateway: GatewayInfo = {
      canStop: false,
      canStart: false,
      name: 'kaiden',
      endpoint: 'http://127.0.0.1:17670',
      type: 'local',
      driver: 'vm',
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    };

    beforeEach(() => {
      // only the default base image has a value, so the other preferences keep their fallback
      vi.mocked(preferences.get).mockImplementation(key =>
        key === AgentSandboxSettings.DefaultBaseImage ? defaultBaseImage : undefined,
      );
      vi.mocked(configurationRegistry.getConfiguration).mockReturnValue(preferences);
      vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue(addonAgent);
      vi.mocked(agentRegistry.getAddonImages).mockReturnValue([agentAddon]);
      vi.mocked(agentRegistry.supportsAddons).mockReturnValue(true);
      vi.mocked(sandboxImageBuilder.getRuntime).mockResolvedValue('podman');
      vi.mocked(sandboxImageBuilder.build).mockResolvedValue({ image: builtImage });
    });

    test.each([
      { description: 'the default base image', image: undefined, from: defaultBaseImage },
      { description: 'the project image', image: 'quay.io/me/project:1', from: 'quay.io/me/project:1' },
    ])('builds the agent on $description', async ({ image, from }) => {
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ image });

      await manager.create({ ...defaultOptions, image });

      expect(sandboxImageBuilder.build).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'kaiden' }),
        'podman',
        from,
        [agentAddon],
      );
      expect(sandboxImageBuilder.getRuntime).toHaveBeenCalledTimes(1);
      expect(sdkSandbox.create).toHaveBeenCalledWith(
        expect.objectContaining({ image: builtImage, rawSpec: undefined }),
      );
    });

    test('builds the addons of the agent, then the selected ones', async () => {
      await manager.create({ ...defaultOptions, addonImages: [selectedAddon] });

      expect(sandboxImageBuilder.build).toHaveBeenCalledWith(expect.anything(), 'podman', defaultBaseImage, [
        agentAddon,
        selectedAddon,
      ]);
    });

    test('fails when there is neither a project image nor a default base image', async () => {
      vi.mocked(preferences.get).mockReturnValue('');

      await expect(manager.create(defaultOptions)).rejects.toThrow(
        'set a project image or the "agentWorkspace.defaultBaseImage" preference',
      );

      expect(sandboxImageBuilder.build).not.toHaveBeenCalled();
      expect(sdkSandbox.create).not.toHaveBeenCalled();
    });

    test.each([
      {
        description: 'the addon of the agent is not registered',
        refuse: (): unknown => vi.mocked(agentRegistry.getAddonImages).mockReturnValue([]),
        error: 'check that the addons catalog provides kaiden.claude',
      },
      {
        description: 'the gateway cannot use a local build',
        refuse: (): unknown =>
          vi.mocked(sandboxImageBuilder.getRuntime).mockRejectedValue(new Error('unsupported gateway')),
        error: 'unsupported gateway',
      },
    ])('is refused before changing anything when $description', async ({ refuse, error }) => {
      refuse();

      await expect(manager.create({ ...defaultOptions, replaceConfig: true })).rejects.toThrow(error);

      expect(SandboxConfigWriter.prototype.removeConfig).not.toHaveBeenCalled();
      expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).not.toHaveBeenCalled();
      expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
      expect(sdkSandbox.create).not.toHaveBeenCalled();
    });

    test.each([
      { description: 'without mounts', supportsMounts: false, mountConfig: {} },
      {
        description: 'next to the project mount',
        supportsMounts: true,
        mountConfig: {
          mounts: [{ type: 'bind', source: '/tmp/my-project', target: '/sandbox/my-project', read_only: false }],
        },
      },
    ])('boots from a staged rootfs tarball $description', async ({ supportsMounts, mountConfig }) => {
      vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([vmGateway]);
      vi.mocked(openshellGateway.supportsMounts).mockResolvedValue(supportsMounts);
      vi.mocked(sandboxImageBuilder.build).mockResolvedValue({
        driverConfig: { rootfs_tar_staging_token: 'staging-token' },
      });

      await manager.create(defaultOptions);

      const spec = vi.mocked(sdkSandbox.create).mock.calls[0]?.[0];
      assert(spec);
      expect(spec.image).toBeUndefined();
      expect(spec.rawSpec).toEqual({
        template: {
          image: undefined,
          driverConfig: { vm: { ...mountConfig, rootfs_tar_staging_token: 'staging-token' } },
        },
      });
    });

    test('passes the variables of the built image, the sandbox configuration ones winning', async () => {
      vi.mocked(sandboxImageBuilder.build).mockResolvedValue({
        image: builtImage,
        environment: { CLAUDE_CODE_EXECUTABLE: '/usr/local/bin/claude', SHARED: 'image' },
      });
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
        environment: [{ name: 'SHARED', value: 'sandbox' }],
      });

      await manager.create(defaultOptions);

      expect(sdkSandbox.create).toHaveBeenCalledWith(
        expect.objectContaining({
          environment: { CLAUDE_CODE_EXECUTABLE: '/usr/local/bin/claude', SHARED: 'sandbox' },
        }),
      );
    });

    test('does not build when a mount host path does not exist', async () => {
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
        mounts: [{ host: '/missing', target: '/sandbox/missing', ro: false }],
      });
      vi.mocked(realpath).mockImplementation(async path => {
        if (path === '/missing') throw new Error('ENOENT');
        return String(path);
      });

      await expect(manager.create(defaultOptions)).rejects.toThrow('Mount host path does not exist: /missing');

      expect(sandboxImageBuilder.build).not.toHaveBeenCalled();
    });

    test('cleans up the model secret and creates no sandbox when the build fails', async () => {
      vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({ secretName: 'my-secret' });
      vi.mocked(sandboxImageBuilder.build).mockRejectedValue(new Error('build failed'));

      await expect(manager.create(defaultOptions)).rejects.toThrow('build failed');

      expect(sdkSandbox.create).not.toHaveBeenCalled();
      expect(secretManager.remove).toHaveBeenCalledWith('my-secret', 'kaiden');
    });
  });

  test('builds nothing for an agent that is not provided as an addon', async () => {
    await manager.create(defaultOptions);

    expect(sandboxImageBuilder.getRuntime).not.toHaveBeenCalled();
    expect(sandboxImageBuilder.build).not.toHaveBeenCalled();
  });

  test('refuses addons for an agent that is not provided as an addon', async () => {
    await expect(manager.create({ ...defaultOptions, addonImages: ['ghcr.io/openkaiden/git:2'] })).rejects.toThrow(
      `addons cannot be added to agent "${mockAgent.name}"`,
    );

    expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('calls agent.preWorkspaceStart with correct context', async () => {
    const preWorkspaceStart = vi.fn();
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({ ...mockAgent, preWorkspaceStart });
    vi.mocked(providerRegistry.getInferenceConnectionCredentials).mockReturnValue({
      credentials: { 'claude:tokens': 'sk-ant-secret' },
      llmMetadataName: 'anthropic',
      endpoint: 'https://api.anthropic.com',
    });
    vi.mocked(secretManager.create).mockResolvedValue({ name: 'my-sandbox-anthropic' });

    const options = { ...defaultOptions, model: 'anthropic::claude-3-5-sonnet::' };
    await manager.create(options);

    expect(preWorkspaceStart).toHaveBeenCalledWith({
      model: {
        llmMetadata: { name: 'anthropic' },
        model: { label: 'claude-3-5-sonnet' },
        endpoint: 'https://api.anthropic.com',
      },
      configurationFiles: [],
      workspace: expect.anything(),
    });
  });

  test('uploads updated configuration files to sandbox', async () => {
    const configFile = {
      path: '/home/user/.config/agent/config.toml',
      read: vi.fn().mockResolvedValue(''),
    };
    const preWorkspaceStart = vi
      .fn()
      .mockImplementation(async (ctx: { configurationFiles: Array<{ update(c: string): Promise<void> }> }) => {
        await ctx.configurationFiles[0]!.update('key = "value"');
      });
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      configurationFiles: [configFile],
      preWorkspaceStart,
    });

    await manager.create(defaultOptions);

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([{ local: expect.any(String), remote: '/home/user/.config/agent/config.toml' }]),
    );
  });

  test('uploads sandbox filesystem even when agent has no config files', async () => {
    await manager.create(defaultOptions);

    expect(getSandboxUploads()).toEqual(expect.arrayContaining([{ local: '/tmp/my-project', remote: '.' }]));
  });

  test('uploads config files even when preWorkspaceStart does not update them', async () => {
    const configFile = {
      path: '/home/user/.config/agent/config.toml',
      read: vi.fn().mockResolvedValue('initial content'),
    };
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      configurationFiles: [configFile],
    });

    await manager.create(defaultOptions);

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([{ local: expect.any(String), remote: '/home/user/.config/agent/config.toml' }]),
    );
  });

  test('uploads selected skills into the agent destination skills folder', async () => {
    const options = {
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/github', '/home/user/.kaiden/skills/kubernetes'],
    };

    await manager.create(options);

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([
        { local: '/home/user/.kaiden/skills/github', remote: '.claude/skills' },
        { local: '/home/user/.kaiden/skills/kubernetes', remote: '.claude/skills' },
      ]),
    );
  });

  test('uploads custom path mounts with relative sandbox target', async () => {
    vi.mocked(lstat).mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    } as Stats);
    const mounts = [{ host: '/Users/fbricon/Dev/projects/gh-dashboard', target: 'gh-dashboard', ro: false }];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
    await manager.create({
      ...defaultOptions,
      mounts,
    });

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([{ local: '/Users/fbricon/Dev/projects/gh-dashboard', remote: '.' }]),
    );
  });

  test('uploads safe resolved mounts to the openshell sandbox', async () => {
    const mounts = [
      { host: '$SOURCES/subdir', target: '$SOURCES/subdir', ro: false },
      { host: '$HOME/.gitconfig', target: '$HOME/.gitconfig', ro: true },
    ];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
    await manager.create({
      ...defaultOptions,
      mounts,
    });

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([
        { local: '/tmp/my-project', remote: '.' },
        { local: resolve('/tmp/my-project', './subdir'), remote: 'subdir' },
        { local: resolve(homedir(), '.gitconfig'), remote: '~/.gitconfig' },
      ]),
    );
  });

  describe('bind mounts', () => {
    beforeEach(() => {
      vi.mocked(openshellGateway.supportsMounts).mockResolvedValue(true);
      vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
        {
          canStop: false,
          canStart: false,
          name: 'kaiden',
          endpoint: 'http://127.0.0.1:17670',
          type: 'local',
          driver: 'podman',
          gatewayState: { reachable: true, health: 'healthy', compatible: true },
        },
      ]);
    });

    test.each([
      'podman',
      'docker',
    ] as const)('mounts project but uploads skills and agent config using %s', async driver => {
      vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
        {
          canStop: false,
          canStart: false,
          name: 'kaiden',
          endpoint: 'http://127.0.0.1:17670',
          type: 'local',
          driver,
          gatewayState: { reachable: true, health: 'healthy', compatible: true },
        },
      ]);
      vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
        ...mockAgent,
        configurationFiles: [
          { path: '.claude/settings.json', read: vi.fn().mockResolvedValue('{}') },
          { path: '.claude.json', read: vi.fn().mockResolvedValue('{}') },
        ],
      });

      await manager.create({ ...defaultOptions, skills: ['/home/user/.kaiden/skills/github'] });

      expect(openshellGateway.supportsMounts).toHaveBeenCalledWith(expect.objectContaining({ name: 'kaiden', driver }));
      expect(getSandboxUploads()).toEqual([
        { local: expect.any(String), remote: '.claude/settings.json' },
        { local: expect.any(String), remote: '.claude.json' },
        { local: '/home/user/.kaiden/skills/github', remote: '.claude/skills' },
      ]);
      expect(vi.mocked(sdkSandbox.create).mock.calls[0]?.[0]?.rawSpec?.template).toEqual(
        expect.objectContaining({
          image: mockAgent.baseImage,
          driverConfig: {
            [driver]: {
              mounts: [{ type: 'bind', source: '/tmp/my-project', target: '/sandbox/my-project', read_only: false }],
            },
          },
        }),
      );
    });

    test('rejects conflicting sources before creating a sandbox', async () => {
      const mounts = [{ host: '/different/project', target: '/sandbox/my-project', ro: false }];
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
      await expect(
        manager.create({
          ...defaultOptions,
          mounts,
        }),
      ).rejects.toThrow('Conflicting bind mount sources for target "/sandbox/my-project"');
      expect(sdkSandbox.create).not.toHaveBeenCalled();
    });

    test.each([
      'podman',
      'docker',
      'vm',
      undefined,
    ] as const)('uploads project, skills and configured paths when mount support is unavailable: %s', async driver => {
      vi.mocked(openshellGateway.supportsMounts).mockResolvedValue(false);
      vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([
        {
          canStop: false,
          canStart: false,
          name: 'kaiden',
          endpoint: 'http://127.0.0.1:17670',
          driver,
          gatewayState: { reachable: true, health: 'healthy', compatible: true },
        },
      ]);

      const mounts = [{ host: '$HOME/.gitconfig', target: '$HOME/.gitconfig', ro: true }];
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
      await manager.create({
        ...defaultOptions,
        skills: ['/home/user/.kaiden/skills/github'],
        mounts,
      });

      expect(vi.mocked(sdkSandbox.create).mock.calls[0]?.[0]?.rawSpec).toBeUndefined();
      expect(getSandboxUploads()).toEqual(
        expect.arrayContaining([
          { local: '/tmp/my-project', remote: '.' },
          { local: '/home/user/.kaiden/skills/github', remote: '.claude/skills' },
          { local: resolve(homedir(), '.gitconfig'), remote: '~/.gitconfig' },
        ]),
      );
    });

    test('uses bind mounts for configured paths when the gateway supports them', async () => {
      const mounts = [
        { host: '$SOURCES', target: '/sandbox/my-project/', ro: true },
        { host: '$SOURCES/subdir', target: '$SOURCES/subdir', ro: false },
        { host: '$HOME/.gitconfig', target: '$HOME/.gitconfig', ro: true },
      ];
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
      await manager.create({
        ...defaultOptions,
        mounts,
      });

      expect(getSandboxUploads()).toEqual([]);
      expect(vi.mocked(sdkSandbox.create).mock.calls[0]?.[0]?.rawSpec?.template).toEqual(
        expect.objectContaining({
          driverConfig: {
            podman: {
              mounts: [
                { type: 'bind', source: '/tmp/my-project', target: '/sandbox/my-project', read_only: true },
                {
                  type: 'bind',
                  source: resolve('/tmp/my-project', 'subdir'),
                  target: '/sandbox/subdir',
                  read_only: false,
                },
                {
                  type: 'bind',
                  source: resolve(homedir(), '.gitconfig'),
                  target: '/sandbox/.gitconfig',
                  read_only: true,
                },
              ],
            },
          },
        }),
      );
    });

    test('keeps sandbox-root mounts as uploads when bind mounts cannot target the sandbox root', async () => {
      const mounts = [{ host: '$HOME', target: '$HOME', ro: false }];
      vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
      await manager.create({ ...defaultOptions, mounts });

      expect(getSandboxUploads()).toEqual(expect.arrayContaining([{ local: '/home/testuser', remote: '~' }]));
      expect(vi.mocked(sdkSandbox.create).mock.calls[0]?.[0]?.rawSpec?.template?.driverConfig).toEqual({
        podman: {
          mounts: [{ type: 'bind', source: '/tmp/my-project', target: '/sandbox/my-project', read_only: false }],
        },
      });
    });
  });

  test('uploads broad host access mounts when creating an openshell sandbox', async () => {
    const mounts = [
      { host: '$HOME', target: '$HOME', ro: false },
      { host: '/', target: '/', ro: false },
    ];
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ mounts });
    await manager.create({
      ...defaultOptions,
      mounts,
    });

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([
        { local: '/tmp/my-project', remote: '.' },
        { local: homedir(), remote: '~' },
        { local: '/', remote: '/' },
      ]),
    );
  });

  test('resolves relative destination skills folders under the sandbox home', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({
      ...mockAgent,
      destinationSkillsFolder: '.agents/skills',
    });

    await manager.create({
      ...defaultOptions,
      skills: ['/home/user/.kaiden/skills/github'],
    });

    expect(getSandboxUploads()).toEqual(
      expect.arrayContaining([{ local: '/home/user/.kaiden/skills/github', remote: '.agents/skills' }]),
    );
  });

  test('throws when agent is not found in registry and does not write sandbox.json', async () => {
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue(undefined);

    await expect(manager.create(defaultOptions)).rejects.toThrow('agent claude not registered');

    expect(sdkSandbox.create).not.toHaveBeenCalled();
    expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).not.toHaveBeenCalled();
  });

  test('updates policy with structured endpoints after sandbox creation for deny mode with hosts', async () => {
    const options = {
      ...defaultOptions,
      network: { mode: 'deny' as const, hosts: ['registry.npmjs.org', 'pypi.python.org'] },
    };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });

    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.not.objectContaining({ policy: expect.anything() }));
    expect(openshellPolicyManager.updatePolicy).toHaveBeenCalledWith(
      'my-sandbox',
      openshellNetworkPolicy.buildPolicyObject(options.network),
      'kaiden',
    );
  });

  test('updates policy with the remote MCP servers selected for a deny mode sandbox', async () => {
    const servers = [{ name: 'atlassian', url: 'https://mcp.atlassian.com/v1/mcp' }];
    const options = { ...defaultOptions, network: { mode: 'deny' as const }, mcp: { servers } };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      network: options.network,
      mcp: { servers },
    });

    await manager.create(options);

    expect(openshellPolicyManager.updatePolicy).toHaveBeenCalledWith(
      'my-sandbox',
      expect.objectContaining({
        networkPolicies: {
          'kdn-mcp': expect.objectContaining({
            endpoints: [expect.objectContaining({ host: 'mcp.atlassian.com', port: 443 })],
            binaries: [expect.objectContaining({ path: '/**/claude' })],
          }),
        },
      }),
      'kaiden',
    );
  });

  test('does not allow remote MCP servers coming only from the project workspace configuration', async () => {
    const options = { ...defaultOptions, network: { mode: 'deny' as const } };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      network: options.network,
      mcp: { servers: [{ name: 'repo', url: 'https://mcp.example.com/mcp' }] },
    });

    await manager.create(options);

    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('does not set policy for deny mode with no hosts and no model endpoint', async () => {
    const options = { ...defaultOptions, network: { mode: 'deny' as const } };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });

    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.not.objectContaining({ policy: expect.anything() }));
    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('does not set policy for deny mode with empty hosts and no model endpoint', async () => {
    const options = { ...defaultOptions, network: { mode: 'deny' as const, hosts: [] } };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });

    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.not.objectContaining({ policy: expect.anything() }));
    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('does not set policy for allow mode with no model endpoint', async () => {
    const options = {
      ...defaultOptions,
      network: { mode: 'allow' as const, hosts: ['registry.npmjs.org'] },
    };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });

    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.not.objectContaining({ policy: expect.anything() }));
    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('does not set policy when network is undefined and no model endpoint', async () => {
    await manager.create(defaultOptions);

    expect(sdkSandbox.create).toHaveBeenCalledWith(expect.not.objectContaining({ policy: expect.anything() }));
    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('deletes sandbox and rethrows when updatePolicy fails', async () => {
    const options = {
      ...defaultOptions,
      network: { mode: 'deny' as const, hosts: ['registry.npmjs.org'] },
    };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });
    vi.mocked(openshellPolicyManager.updatePolicy).mockRejectedValue(new Error('policy update failed'));
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await expect(manager.create(options)).rejects.toThrow('policy update failed');

    expect(sdkSandbox.delete).toHaveBeenCalledWith('my-sandbox');
    expect(sdkSandbox.waitDeleted).toHaveBeenCalledWith('my-sandbox', 120);
  });

  test.each([
    'timed out waiting for sandbox',
    'connection lost',
    'sandbox entered error phase',
  ])('preserves the sandbox for inspection when readiness fails: %s', async message => {
    vi.mocked(sdkSandbox.waitReady).mockRejectedValue(new Error(message));

    await expect(manager.create(defaultOptions)).rejects.toThrow(message);

    expect(sdkSandbox.delete).not.toHaveBeenCalled();
    expect(openshellSdkFileTransfer.uploadToSandbox).not.toHaveBeenCalled();
    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
    expect(apiSender.send).toHaveBeenCalledTimes(2);
    expect(mockTask.status).toBe('failure');
  });

  test('rolls back and waits for deletion when an upload fails', async () => {
    vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockRejectedValue(new Error('upload failed'));

    await expect(manager.create(defaultOptions)).rejects.toThrow('upload failed');

    expect(sdkSandbox.delete).toHaveBeenCalledWith('my-sandbox');
    expect(sdkSandbox.waitDeleted).toHaveBeenCalledWith('my-sandbox', 120);
    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('reports both setup and rollback errors', async () => {
    vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockRejectedValue(new Error('upload failed'));
    vi.mocked(sdkSandbox.waitDeleted).mockRejectedValue(new Error('deletion timed out'));

    await expect(manager.create(defaultOptions)).rejects.toThrow(
      'upload failed; failed to clean up sandbox "my-sandbox": deletion timed out',
    );
    expect(mockTask.error).toContain('deletion timed out');
  });

  test('cleans up secret and profile when sandbox readiness fails', async () => {
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({
      secretName: 'my-sandbox-secret',
      clonedProfile: 'my-sandbox-profile',
    });
    vi.mocked(sdkSandbox.waitReady).mockRejectedValue(new Error('timed out'));

    await expect(manager.create(defaultOptions)).rejects.toThrow('timed out');

    expect(secretManager.remove).toHaveBeenCalledWith('my-sandbox-secret', 'kaiden');
    expect(secretManager.removeProfile).toHaveBeenCalledWith('my-sandbox-profile', 'kaiden');
    expect(sdkSandbox.delete).not.toHaveBeenCalled();
  });

  test('cleans up secret and profile when upload fails', async () => {
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({
      secretName: 'my-sandbox-secret',
      clonedProfile: 'my-sandbox-profile',
    });
    vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockRejectedValue(new Error('upload failed'));

    await expect(manager.create(defaultOptions)).rejects.toThrow('upload failed');

    expect(sdkSandbox.delete).toHaveBeenCalledWith('my-sandbox');
    expect(secretManager.remove).toHaveBeenCalledWith('my-sandbox-secret', 'kaiden');
    expect(secretManager.removeProfile).toHaveBeenCalledWith('my-sandbox-profile', 'kaiden');
  });

  test('emits agent-sandbox-update even when creation fails', async () => {
    const options = {
      ...defaultOptions,
      network: { mode: 'deny' as const, hosts: ['registry.npmjs.org'] },
    };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });
    vi.mocked(openshellPolicyManager.updatePolicy).mockRejectedValue(new Error('policy update failed'));
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await expect(manager.create(options)).rejects.toThrow('policy update failed');

    expect(apiSender.send).toHaveBeenCalledTimes(2);
    expect(apiSender.send).toHaveBeenNthCalledWith(1, 'agent-sandbox-update');
    expect(apiSender.send).toHaveBeenNthCalledWith(2, 'agent-sandbox-update');
  });

  test('emits agent-sandbox-update on successful creation', async () => {
    await manager.create(defaultOptions);

    expect(apiSender.send).toHaveBeenCalledTimes(2);
    expect(apiSender.send).toHaveBeenNthCalledWith(1, 'agent-sandbox-update');
    expect(apiSender.send).toHaveBeenNthCalledWith(2, 'agent-sandbox-update');
  });

  test('attaches secret to sandbox when ensureSecretForSandbox returns a secret', async () => {
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({
      secretName: 'my-sandbox-secret',
      clonedProfile: 'vertex-ai-clone',
    });

    const options = { ...defaultOptions, model: 'vertexai::claude-sonnet-4::' };
    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: expect.arrayContaining(['my-sandbox-secret']),
        labels: expect.objectContaining({
          [SECRET_LABEL]: 'my-sandbox-secret',
        }),
      }),
    );
  });

  test('does not pass env parameter when credentialsEnvironment is empty', async () => {
    const options = { ...defaultOptions };
    await manager.create(options);

    const call = vi.mocked(sdkSandbox.create).mock.calls[0]![0];
    expect(call!.environment).toBeUndefined();
  });

  test('filters out empty string values from environment before createSandbox', async () => {
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      environment: [
        { name: 'VALID_VAR', value: 'valid-value' },
        { name: 'EMPTY_VAR', value: '' },
      ],
    } as AgentWorkspaceConfiguration);

    const options = { ...defaultOptions };
    await manager.create(options);

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: {
          VALID_VAR: 'valid-value',
        },
      }),
    );
    const call = vi.mocked(sdkSandbox.create).mock.calls[0]![0];
    expect(call!.environment).not.toHaveProperty('EMPTY_VAR');
  });

  test('does not pass env when all environment values are filtered out', async () => {
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      environment: [
        { name: 'EMPTY_VAR_1', value: '' },
        { name: 'EMPTY_VAR_2', value: '' },
      ],
    } as AgentWorkspaceConfiguration);

    const options = { ...defaultOptions };
    await manager.create(options);

    const call = vi.mocked(sdkSandbox.create).mock.calls[0]![0];
    expect(call!.environment).toBeUndefined();
  });

  test('updates policy with model endpoint', async () => {
    vi.mocked(providerRegistry.getInferenceConnectionCredentials).mockReturnValue({
      credentials: { api_key: 'sk-test' },
      llmMetadataName: 'openai',
      endpoint: 'https://api.example.com/v1',
    });
    vi.mocked(secretManager.create).mockResolvedValue({ name: 'my-sandbox-openai' });

    const options = { ...defaultOptions, model: 'openai::gpt-4o::https://api.example.com/v1' };
    await manager.create(options);

    expect(openshellPolicyManager.updatePolicy).toHaveBeenCalledWith(
      'my-sandbox',
      openshellNetworkPolicy.buildPolicyObject(undefined, 'https://api.example.com/v1'),
      'kaiden',
    );
  });

  test('rewrites localhost model endpoint to host.openshell.internal', async () => {
    const preWorkspaceStart = vi.fn();
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue({ ...mockAgent, preWorkspaceStart });
    vi.mocked(providerRegistry.getInferenceConnectionCredentials).mockReturnValue({
      credentials: {},
      llmMetadataName: 'ollama',
      endpoint: 'http://localhost:11434/v1',
    });

    const options = { ...defaultOptions, model: 'ollama::qwen3::http://localhost:11434/v1' };
    await manager.create(options);

    expect(preWorkspaceStart).toHaveBeenCalledWith(
      expect.objectContaining({
        model: expect.objectContaining({
          endpoint: 'http://host.openshell.internal:11434/v1',
        }),
      }),
    );
    expect(openshellPolicyManager.updatePolicy).toHaveBeenCalledWith(
      'my-sandbox',
      openshellNetworkPolicy.buildPolicyObject(undefined, 'http://localhost:11434/v1'),
      'kaiden',
    );
  });

  test('does not update policy when model has no endpoint', async () => {
    vi.mocked(providerRegistry.getInferenceConnectionCredentials).mockReturnValue({
      credentials: { api_key: 'sk-test' },
      llmMetadataName: 'anthropic',
    });
    vi.mocked(secretManager.create).mockResolvedValue({ name: 'my-sandbox-anthropic' });

    const options = { ...defaultOptions, model: 'anthropic::claude-sonnet-4-20250514' };
    await manager.create(options);

    expect(openshellPolicyManager.updatePolicy).not.toHaveBeenCalled();
  });

  test('updates policy for endpoint extracted from model ID when connectionInfo is unavailable', async () => {
    vi.mocked(providerRegistry.getInferenceConnectionCredentials).mockReturnValue(undefined);

    const options = { ...defaultOptions, model: 'ollama::qwen3:0.6b::http://localhost:11434/v1' };
    await manager.create(options);

    expect(openshellPolicyManager.updatePolicy).toHaveBeenCalledWith(
      'my-sandbox',
      openshellNetworkPolicy.buildPolicyObject(undefined, 'http://localhost:11434/v1'),
      'kaiden',
    );
  });

  test('updates policy with both network and model endpoints together', async () => {
    vi.mocked(providerRegistry.getInferenceConnectionCredentials).mockReturnValue({
      credentials: { api_key: 'sk-test' },
      llmMetadataName: 'openai',
      endpoint: 'https://api.openai.com/v1',
    });
    vi.mocked(secretManager.create).mockResolvedValue({ name: 'my-sandbox-openai' });

    const options = {
      ...defaultOptions,
      model: 'openai::gpt-4o::https://api.openai.com/v1',
      network: { mode: 'deny' as const, hosts: ['registry.npmjs.org'] },
    };
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({ network: options.network });

    await manager.create(options);

    expect(openshellPolicyManager.updatePolicy).toHaveBeenCalledWith(
      'my-sandbox',
      openshellNetworkPolicy.buildPolicyObject(options.network, 'https://api.openai.com/v1'),
      'kaiden',
    );
  });
});

describe('create – no-folder sandbox', () => {
  const noFolderOptions: AgentSandboxCreateOptions = {
    agent: 'claude',
    name: 'empty-sandbox',
    model: 'ramalama::granite-4.6::',
    gateway: 'kaiden',
  };

  const mockAgent: Agent = {
    id: 'claude',
    name: 'Claude Code',
    description: 'Test agent',
    command: 'claude',
    configurationFiles: [],
    destinationSkillsFolder: '${HOME}/.claude/skills',
    async preWorkspaceStart(): Promise<void> {},
  };

  beforeEach(() => {
    vi.mocked(sdkSandbox.create).mockResolvedValue(undefined);
    vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue(mockAgent);
    vi.mocked(readFile).mockRejectedValue(mockEnoent());
    vi.mocked(realpath).mockImplementation(async (p: unknown) => p as string);
  });

  test('rejects sandbox name containing path-traversal characters', async () => {
    await expect(manager.create({ ...noFolderOptions, name: '../../etc' })).rejects.toThrow(
      'Sandbox name must contain only lowercase letters (a-z), digits (0-9), and hyphens (-)',
    );
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('throws when sourcePath is absent and name is not provided', async () => {
    await expect(manager.create({ ...noFolderOptions, name: undefined })).rejects.toThrow(
      'sandbox name is required when no project folder is specified',
    );
    expect(sdkSandbox.create).not.toHaveBeenCalled();
  });

  test('creates sandbox without source file uploads when sourcePath is absent', async () => {
    await manager.create(noFolderOptions);

    expect(sdkSandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'empty-sandbox',
        labels: expect.objectContaining({ gateway: 'kaiden' }),
      }),
    );
    expect(openshellSdkFileTransfer.uploadToSandbox).not.toHaveBeenCalled();
  });

  test('does not add WORKSPACE_LABEL when sourcePath is absent', async () => {
    await manager.create(noFolderOptions);

    const callArg = vi.mocked(sdkSandbox.create).mock.calls[0]![0]!;
    expect(callArg.labels).toEqual({ gateway: 'kaiden', [AGENT_LABEL]: 'claude' });
  });

  test('writes config to global directory scoped by gateway and name', async () => {
    await manager.create(noFolderOptions);

    expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'empty-sandbox', gateway: 'kaiden' }),
      join('/mock/data/agent-workspaces', 'kaiden', 'empty-sandbox'),
    );
  });

  test('replaceConfig removes config from global directory when sourcePath is absent', async () => {
    await manager.create({ ...noFolderOptions, replaceConfig: true });

    expect(SandboxConfigWriter.prototype.removeConfig).toHaveBeenCalledWith(
      join('/mock/data/agent-workspaces', 'kaiden', 'empty-sandbox'),
    );
  });

  test('uploads mounts with absolute paths and warns about skipped $SOURCES mounts', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(SandboxConfigWriter.prototype.writeWorkspaceConfig).mockResolvedValue({
      mounts: [
        { host: '/Users/me/repos/lib', target: 'lib', ro: false },
        { host: '$SOURCES/sub', target: 'sub', ro: true },
      ],
    } as AgentWorkspaceConfiguration);

    await manager.create(noFolderOptions);

    expect(getSandboxUploads()).toEqual([{ local: '/Users/me/repos/lib', remote: 'lib' }]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipping mount "$SOURCES/sub"'));
    warnSpy.mockRestore();
  });

  test('merges into existing config at global directory', async () => {
    vi.mocked(readFile).mockResolvedValue(JSON.stringify({ skills: ['/existing/skill'] }));

    await manager.create({ ...noFolderOptions, network: { mode: 'allow' } });

    expect(SandboxConfigWriter.prototype.writeWorkspaceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ network: { mode: 'allow' } }),
      join('/mock/data/agent-workspaces', 'kaiden', 'empty-sandbox'),
    );
  });
});

describe('getWorkspaceAddonImages', () => {
  const agent: Agent = {
    id: 'claude',
    name: 'Claude Code',
    description: 'Test agent',
    command: 'claude',
    configurationFiles: [],
    destinationSkillsFolder: '${HOME}/.claude/skills',
    addonIds: ['claude'],
    async preWorkspaceStart(): Promise<void> {},
  };

  test.each([
    { label: 'no images', agentImages: undefined, selected: undefined, expected: [] },
    {
      label: 'only the agent images',
      agentImages: ['quay.io/openkaiden/claude:1'],
      selected: undefined,
      expected: ['quay.io/openkaiden/claude:1'],
    },
    {
      label: 'the agent images first, then the selected ones without duplicates',
      agentImages: ['quay.io/openkaiden/claude:1'],
      selected: ['ghcr.io/openkaiden/git:2', 'quay.io/openkaiden/claude:1', 'ghcr.io/openkaiden/git:2'],
      expected: ['quay.io/openkaiden/claude:1', 'ghcr.io/openkaiden/git:2'],
    },
  ])('returns $label', ({ agentImages, selected, expected }) => {
    vi.mocked(agentRegistry.getAddonImages).mockReturnValue(agentImages);

    expect(manager.getWorkspaceAddonImages(agent, selected)).toEqual(expected);
    expect(agentRegistry.getAddonImages).toHaveBeenCalledWith(agent);
  });
});

describe('checkWorkspaceConfigExists', () => {
  test.each([true, false])('returns %s from the writer for the project .kaiden directory', async exists => {
    vi.mocked(SandboxConfigWriter.prototype.configExists).mockResolvedValue(exists);

    const result = await manager.checkWorkspaceConfigExists('/tmp/my-project');

    expect(result).toBe(exists);
    expect(SandboxConfigWriter.prototype.configExists).toHaveBeenCalledWith(join('/tmp/my-project', '.kaiden'));
  });

  test('returns false for empty sourcePath', async () => {
    const result = await manager.checkWorkspaceConfigExists('');

    expect(result).toBe(false);
    expect(SandboxConfigWriter.prototype.configExists).not.toHaveBeenCalled();
  });

  test('resolves tilde in sourcePath before checking', async () => {
    vi.mocked(SandboxConfigWriter.prototype.configExists).mockResolvedValue(true);

    const result = await manager.checkWorkspaceConfigExists('~/my-project');

    expect(result).toBe(true);
    expect(SandboxConfigWriter.prototype.configExists).toHaveBeenCalledWith(
      join('/home/testuser/my-project', '.kaiden'),
    );
  });
});

describe('checkGlobalWorkspaceConfigExists', () => {
  test.each([true, false])('returns %s from the writer for the global sandbox directory', async exists => {
    vi.mocked(SandboxConfigWriter.prototype.configExists).mockResolvedValue(exists);

    const result = await manager.checkGlobalWorkspaceConfigExists('kaiden', 'my-sandbox');

    expect(result).toBe(exists);
    expect(SandboxConfigWriter.prototype.configExists).toHaveBeenCalledWith(
      join('/mock/data/agent-workspaces', 'kaiden', 'my-sandbox'),
    );
  });

  test('returns false without checking when the gateway is rejected as a path', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await manager.checkGlobalWorkspaceConfigExists('dev..local', 'my-sandbox');

    expect(result).toBe(false);
    expect(SandboxConfigWriter.prototype.configExists).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('invalid sandbox identifier "dev..local/my-sandbox"', expect.any(Error));
  });

  test('returns false without checking when the gateway is empty', async () => {
    const result = await manager.checkGlobalWorkspaceConfigExists('', 'my-sandbox');

    expect(result).toBe(false);
    expect(SandboxConfigWriter.prototype.configExists).not.toHaveBeenCalled();
  });
});

describe('ensureModelSecret', () => {
  const baseOptions: AgentSandboxCreateOptions = {
    sourcePath: '/tmp/my-project',
    agent: 'claude',
    model: 'anthropic::claude-sonnet-4::',
    name: 'my-sandbox',
    gateway: 'kaiden',
  };

  test('skips when sandboxConfiguration already has secrets (e.g. onboarding)', async () => {
    const options = {
      ...baseOptions,
      model: 'anthropic::claude-sonnet-4-20250514::',
      sandboxConfiguration: { secrets: ['anthropic'] },
    } as AgentSandboxCreateOptions;
    await manager.ensureModelSecret(options, 'my-sandbox', 'claude');

    expect(secretManager.ensureSecretForSandbox).not.toHaveBeenCalled();
  });

  test('skips when ensureSecretForSandbox returns undefined (no registered provider)', async () => {
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue(undefined);

    const options = { ...baseOptions, model: 'unknown::model::' };
    await manager.ensureModelSecret(options, 'my-sandbox', 'claude');

    expect(options.secrets).toBeUndefined();
    expect(secretManager.ensureSecretForSandbox).toHaveBeenCalledWith(
      'my-sandbox',
      'unknown::model::',
      'claude',
      'kaiden',
    );
  });

  test('adds secret name to options.secrets when found', async () => {
    vi.mocked(secretManager.ensureSecretForSandbox).mockResolvedValue({
      secretName: 'my-sandbox-secret',
      clonedProfile: 'cursor-clone',
    });

    const options = { ...baseOptions, model: 'cursor::gpt-4o::https://api.cursor.com' };
    await manager.ensureModelSecret(options, 'my-sandbox', 'claude');

    expect(options.secrets).toContain('my-sandbox-secret');
    expect(secretManager.ensureSecretForSandbox).toHaveBeenCalledWith(
      'my-sandbox',
      'cursor::gpt-4o::https://api.cursor.com',
      'claude',
      'kaiden',
    );
  });
});

describe('list', () => {
  test('delegates to SDK client and returns items', async () => {
    mockSdkListSandboxes();

    const result = await manager.listOpenshellSandboxes();

    expect(openshellGatewayStateManager.listGateways).toHaveBeenCalled();
    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith('kaiden');
    expect(result).toHaveLength(2);
    expect(result.flatMap(gw => gw.sandboxes).map(s => s.id)).toEqual(['ws-1', 'ws-2']);
  });

  test('decodes the project label into the project field', async () => {
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'test-sandbox-1',
        phase: 'ready',
        labels: encodeWorkspaceLabels('My Café Project', TEMPLATE_LABEL),
        resourceVersion: '1',
      },
      {
        id: 'ws-2',
        name: 'test-sandbox-2',
        phase: 'ready',
        labels: { [WORKSPACE_LABEL]: Buffer.from('/tmp/ws2').toString('base64url') },
        resourceVersion: '2',
      },
    ]);

    const result = await manager.listOpenshellSandboxes(TEST_GATEWAY.name);

    assert(result[0]);
    expect(result[0].sandboxes.map(s => [s.id, s.template, s.sourcePath])).toEqual([
      ['ws-1', 'My Café Project', undefined],
      ['ws-2', undefined, '/tmp/ws2'],
    ]);
  });

  test('decodes the project label into the project field, separately from the template', async () => {
    const sandbox = { phase: 'ready', resourceVersion: '1' };
    mockSdkListSandboxes([
      { ...sandbox, id: 'ws-1', name: 'with-project', labels: encodeWorkspaceLabels('api', PROJECT_LABEL) },
      { ...sandbox, id: 'ws-2', name: 'with-template', labels: encodeWorkspaceLabels('go', TEMPLATE_LABEL) },
    ]);

    const result = await manager.listOpenshellSandboxes(TEST_GATEWAY.name);

    assert(result[0]);
    expect(result[0].sandboxes.map(({ id, project, template }) => [id, project, template])).toEqual([
      ['ws-1', 'api', undefined],
      ['ws-2', undefined, 'go'],
    ]);
  });

  test('decodes the addon images label into the addonImages field', async () => {
    const images = ['quay.io/openkaiden/claude:1', 'ghcr.io/openkaiden/git:2'];
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'test-sandbox-1',
        phase: 'ready',
        labels: encodeWorkspaceLabels(images.join(','), ADDON_IMAGES_LABEL),
        resourceVersion: '1',
      },
      {
        id: 'ws-2',
        name: 'test-sandbox-2',
        phase: 'ready',
        labels: { [WORKSPACE_LABEL]: Buffer.from('/tmp/ws2').toString('base64url') },
        resourceVersion: '2',
      },
    ]);

    const result = await manager.listOpenshellSandboxes(TEST_GATEWAY.name);

    assert(result[0]);
    expect(result[0].sandboxes.map(s => [s.id, s.addonImages])).toEqual([
      ['ws-1', images],
      ['ws-2', undefined],
    ]);
  });

  test('delegates to SDK client and returns items with specific gateway', async () => {
    mockSdkListSandboxes();

    const result = await manager.listOpenshellSandboxes(ADDITIONAL_GATEWAY.name);

    expect(openshellGatewayStateManager.listGateways).toHaveBeenCalled();
    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith(ADDITIONAL_GATEWAY.name);
    expect(result).toHaveLength(1);
    assert(result[0]);
    expect(result[0].sandboxes).toEqual([]);
  });

  test('returns empty sandboxes when SDK client fails for a gateway', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([TEST_GATEWAY]);
    vi.mocked(openshellSdkClientManager.getClient).mockRejectedValue(new Error('connection refused'));

    const result = await manager.listOpenshellSandboxes();

    expect(result).toHaveLength(1);
    assert(result[0]);
    expect(result[0].sandboxes).toEqual([]);
  });

  test('returns empty when no gateways exist', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue([]);

    const result = await manager.listOpenshellSandboxes();

    expect(result).toEqual([]);
  });
});

describe('listOpenshellGateways', () => {
  const TEST_GATEWAYS: GatewayInfo[] = [
    {
      canStop: false,
      canStart: false,
      name: 'kaiden-local',
      endpoint: 'http://127.0.0.1:17670',
      active: true,
      auth: 'plaintext',
      type: 'local',
      source: 'user',
      gatewayState: { reachable: true, health: 'healthy', compatible: true },
    },
    {
      canStop: false,
      canStart: false,
      name: 'remote-vm',
      endpoint: 'https://127.0.0.1:17670',
      active: false,
      auth: 'mtls',
      type: 'remote',
      source: 'user',
      is_remote: true,
      remote_host: 'user@gateway-alias',
      resolved_host: '10.0.0.5',
      gatewayState: { reachable: false, health: 'unknown', compatible: true },
    },
  ];

  test('returns the cached gateway-state snapshot', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue(TEST_GATEWAYS);

    const result = await manager.listOpenshellGateways();

    expect(openshellGatewayStateManager.listGateways).toHaveBeenCalled();
    expect(result).toEqual(TEST_GATEWAYS);
    expect(result).not.toBe(TEST_GATEWAYS);
  });

  test('IPC handler returns OpenShell gateways', async () => {
    vi.mocked(openshellGatewayStateManager.listGateways).mockReturnValue(TEST_GATEWAYS);
    const handler = vi
      .mocked(ipcHandle)
      .mock.calls.find(([channel]) => channel === 'agent-sandbox:listOpenshellGateways')?.[1];

    expect(handler).toBeDefined();
    await expect(handler?.({} as IpcMainInvokeEvent)).resolves.toEqual(TEST_GATEWAYS);
  });
});

describe('remove', () => {
  test('refreshes sandboxes while SDK deletion is still pending and keeps the task running', async () => {
    vi.useFakeTimers();
    let finishDelete!: () => void;
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockReturnValue(
      new Promise<void>(resolve => {
        finishDelete = resolve;
      }),
    );

    try {
      const deletion = manager.remove('ws-1', 'kaiden');
      await vi.advanceTimersByTimeAsync(500);

      expect(sdkSandbox.delete).toHaveBeenCalledWith('test-sandbox-1');
      expect(apiSender.send).toHaveBeenCalledExactlyOnceWith('agent-sandbox-update');
      expect(mockTask.state).toBe('running');
      expect(mockTask.status).toBe('in-progress');
      expect(rm).not.toHaveBeenCalled();

      finishDelete();
      await deletion;

      expect(mockTask.state).toBe('completed');
      expect(mockTask.status).toBe('success');
      expect(sdkSandbox.waitDeleted).toHaveBeenCalledWith('test-sandbox-1', 120);
    } finally {
      vi.useRealTimers();
    }
  });

  test('deletes through the SDK and returns the sandbox id', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    const result = await manager.remove('ws-1', 'kaiden');

    expect(sdkSandbox.delete).toHaveBeenCalledWith('test-sandbox-1');
    expect(sdkSandbox.waitDeleted).toHaveBeenCalledWith('test-sandbox-1', 120);
    expect(result).toEqual({ id: 'ws-1' });
  });

  test('creates a task with sandbox name and sets success status on completion', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('ws-1', 'kaiden');

    expect(taskManager.createTask).toHaveBeenCalledWith({ title: 'Deleting sandbox "test-sandbox-1"' });
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test('uses sandbox id as fallback when sandbox not found in list', async () => {
    mockSdkListSandboxes([]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('unknown-id', 'kaiden');

    expect(taskManager.createTask).toHaveBeenCalledWith({ title: 'Deleting sandbox "unknown-id"' });
  });

  test('sets task failure status when SDK deletion fails', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockRejectedValue(new Error('sandbox not found: unknown-id'));

    await expect(manager.remove('unknown-id', 'kaiden')).rejects.toThrow('sandbox not found: unknown-id');

    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toContain('sandbox not found: unknown-id');
    expect(mockTask.state).toBe('completed');
  });

  test('preserves error detail in task error message', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockRejectedValue(new Error('failed to remove sandbox: permission denied'));

    await expect(manager.remove('ws-1', 'kaiden')).rejects.toThrow('failed to remove sandbox: permission denied');

    expect(mockTask.error).toBe('Failed to delete sandbox: failed to remove sandbox: permission denied');
  });

  test('emits agent-sandbox-update event', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('ws-1', 'kaiden');

    expect(apiSender.send).toHaveBeenCalledTimes(2);
    expect(apiSender.send).toHaveBeenNthCalledWith(1, 'agent-sandbox-update');
    expect(apiSender.send).toHaveBeenNthCalledWith(2, 'agent-sandbox-update');
    expect(vi.mocked(apiSender.send).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(rm).mock.invocationCallOrder[0]!,
    );
  });

  test('cleans up global config directory after sandbox deletion', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('ws-1', 'kaiden');

    expect(rm).toHaveBeenCalledWith(join('/mock/data/agent-workspaces', 'kaiden', 'test-sandbox-1'), {
      recursive: true,
      force: true,
    });
  });

  test('deletes associated secret via SECRET_LABEL on sandbox removal', async () => {
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'test-sandbox-1',
        phase: 'ready',
        labels: { [SECRET_LABEL]: 'test-sandbox-1-secret' },
        resourceVersion: '1',
      },
    ]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('ws-1', 'kaiden');

    expect(secretManager.remove).toHaveBeenCalledWith('test-sandbox-1-secret', 'kaiden');
  });

  test('deletes the providers of remote MCP servers on sandbox removal, even when the local files cannot be deleted', async () => {
    // long enough to be split over several labels
    const providers = ['one', 'two', 'three'].map(name => `test-workspace-1-${name}-6f1c2a52-9d0e-4b7e-8f43`);
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'test-workspace-1',
        phase: 'ready',
        labels: encodeWorkspaceLabels(providers.join(','), MCP_PROVIDERS_LABEL),
        resourceVersion: '1',
      },
    ]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);
    vi.mocked(rm).mockRejectedValue(new Error('EACCES'));

    await expect(manager.remove('ws-1', 'kaiden')).rejects.toThrow('EACCES');

    expect(sandboxMcpCredentials.remove).toHaveBeenCalledWith('kaiden', providers);
  });

  test('deletes associated profile via PROFILE_LABEL on sandbox removal', async () => {
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'test-sandbox-1',
        phase: 'ready',
        labels: { [PROFILE_LABEL]: 'test-sandbox-1-secret' },
        resourceVersion: '1',
      },
    ]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('ws-1', 'kaiden');

    expect(secretManager.removeProfile).toHaveBeenCalledWith('test-sandbox-1-secret', 'kaiden');
  });

  test('does not fail when secret deletion fails during removal', async () => {
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'test-sandbox-1',
        phase: 'ready',
        labels: { [SECRET_LABEL]: 'test-sandbox-1-secret' },
        resourceVersion: '1',
      },
    ]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);
    vi.mocked(secretManager.remove).mockRejectedValue(new Error('secret not found'));

    const result = await manager.remove('ws-1', 'kaiden');

    expect(result).toEqual({ id: 'ws-1' });
    expect(mockTask.status).toBe('success');
  });

  test('skips secret deletion when no SECRET_LABEL present', async () => {
    mockSdkListSandboxes();
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.remove('ws-1', 'kaiden');

    expect(secretManager.remove).not.toHaveBeenCalled();
  });
});

describe('deleteOpenshellSandbox', () => {
  test('preserves local config when the deletion request fails', async () => {
    vi.mocked(sdkSandbox.delete).mockRejectedValue(new Error('deletion failed'));

    await expect(manager.deleteOpenshellSandbox('my-sandbox', 'kaiden')).rejects.toThrow('deletion failed');

    expect(rm).not.toHaveBeenCalled();
    expect(mockTask.status).toBe('failure');
    expect(mockTask.state).toBe('completed');
    expect(apiSender.send).toHaveBeenCalledTimes(1);
  });

  test('deletes the sandbox from the requested gateway', async () => {
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.deleteOpenshellSandbox('shared-name', 'remote-gateway');

    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith('remote-gateway');
    expect(sdkSandbox.delete).toHaveBeenCalledWith('shared-name');
    expect(sdkSandbox.waitDeleted).toHaveBeenCalledWith('shared-name', 120);
  });

  test('cleans up global config directory after sandbox deletion', async () => {
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.deleteOpenshellSandbox('my-sandbox', 'kaiden');

    expect(rm).toHaveBeenCalledWith(join('/mock/data/agent-workspaces', 'kaiden', 'my-sandbox'), {
      recursive: true,
      force: true,
    });
  });

  test('deletes associated secret via SECRET_LABEL', async () => {
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'my-sandbox',
        phase: 'ready',
        labels: { [SECRET_LABEL]: 'my-sandbox-secret' },
        resourceVersion: '1',
      },
    ]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.deleteOpenshellSandbox('my-sandbox', 'kaiden');

    expect(secretManager.remove).toHaveBeenCalledWith('my-sandbox-secret', 'kaiden');
  });

  test('deletes the providers of remote MCP servers via MCP_PROVIDERS_LABEL', async () => {
    mockSdkListSandboxes([
      {
        id: 'ws-1',
        name: 'my-workspace',
        phase: 'ready',
        labels: encodeWorkspaceLabels('my-workspace-mcp', MCP_PROVIDERS_LABEL),
        resourceVersion: '1',
      },
    ]);
    vi.mocked(sdkSandbox.delete).mockResolvedValue(undefined);

    await manager.deleteOpenshellSandbox('my-workspace', 'kaiden');

    expect(sandboxMcpCredentials.remove).toHaveBeenCalledWith('kaiden', ['my-workspace-mcp']);
  });
});

describe('start and stop OpenShell sandbox', () => {
  const sdkRaw = {
    startSandbox: vi.fn(),
    stopSandbox: vi.fn(),
  };

  beforeEach(() => {
    vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue({ sandbox: sdkSandbox, raw: sdkRaw } as never);
    sdkRaw.startSandbox.mockResolvedValue({});
    sdkRaw.stopSandbox.mockResolvedValue({});
  });

  test.each([
    {
      action: 'start',
      channel: 'agent-sandbox:startOpenshellSandbox',
      method: 'startOpenshellSandbox',
      rpc: sdkRaw.startSandbox,
      title: 'Starting',
    },
    {
      action: 'stop',
      channel: 'agent-sandbox:stopOpenshellSandbox',
      method: 'stopOpenshellSandbox',
      rpc: sdkRaw.stopSandbox,
      title: 'Stopping',
    },
  ] as const)('$action calls the SDK on the requested gateway', async ({ channel, method, rpc, title }) => {
    expect(ipcHandle).toHaveBeenCalledWith(channel, expect.any(Function));

    await manager[method]('my-sandbox', 'remote-gateway');

    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith('remote-gateway');
    expect(rpc).toHaveBeenCalledWith(
      {
        name: 'my-sandbox',
        workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
      },
      { timeoutMs: GRPC_CALL_TIMEOUT_MS },
    );
    expect(taskManager.createTask).toHaveBeenCalledWith({ title: `${title} sandbox "my-sandbox"` });
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });

  test.each([
    { action: 'start', method: 'startOpenshellSandbox', rpc: sdkRaw.startSandbox },
    { action: 'stop', method: 'stopOpenshellSandbox', rpc: sdkRaw.stopSandbox },
  ] as const)('$action records the failure on the task and rethrows', async ({ action, method, rpc }) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      rpc.mockRejectedValue(new Error('sandbox not found'));

      await expect(manager[method]('my-sandbox', 'kaiden')).rejects.toThrow('sandbox not found');

      expect(errorSpy).toHaveBeenCalledWith(
        `[AgentSandboxManager] failed to ${action} sandbox "my-sandbox" on gateway "kaiden"`,
        expect.any(Error),
      );
      expect(mockTask.status).toBe('failure');
      expect(mockTask.error).toBe(`Failed to ${action} sandbox: sandbox not found`);
      expect(mockTask.state).toBe('completed');
      expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('getConfiguration', () => {
  test('reads the configuration from the project .kaiden directory', async () => {
    mockSdkListSandboxes();
    vi.mocked(SandboxConfigWriter.prototype.readConfig).mockResolvedValue({ skills: ['/path/to/skill'] });

    const result = await manager.getConfiguration('ws-1');

    expect(openshellGatewayStateManager.listGateways).toHaveBeenCalled();
    expect(SandboxConfigWriter.prototype.readConfig).toHaveBeenCalledWith(join('/tmp/ws1', '.kaiden'));
    expect(result).toEqual({ skills: ['/path/to/skill'] });
  });

  test('throws when sandbox id is not found in list', async () => {
    mockSdkListSandboxes();

    await expect(manager.getConfiguration('unknown-id')).rejects.toThrow(
      'sandbox "unknown-id" not found. Use "sandbox list" to see available sandboxes.',
    );
  });

  test('rejects when reading the configuration fails', async () => {
    mockSdkListSandboxes();
    vi.mocked(SandboxConfigWriter.prototype.readConfig).mockRejectedValue(new Error('EACCES: permission denied'));

    await expect(manager.getConfiguration('ws-1')).rejects.toThrow('EACCES: permission denied');
  });

  test('reads from global directory for no-folder sandboxes', async () => {
    mockSdkListSandboxes();
    vi.mocked(SandboxConfigWriter.prototype.readConfig).mockResolvedValue({ network: { mode: 'allow' } });

    const result = await manager.getConfiguration('ws-2');

    expect(SandboxConfigWriter.prototype.readConfig).toHaveBeenCalledWith(
      join('/mock/data/agent-workspaces', 'kaiden', 'test-sandbox-2'),
    );
    expect(result).toEqual({ network: { mode: 'allow' } });
  });
});

describe('updateConfiguration', () => {
  test('delegates to kdnCli.updateWorkspaceConfig with the sandbox configuration path', async () => {
    mockSdkListSandboxes();

    await manager.updateConfiguration('ws-1', { skills: ['/path/to/skill'] });

    expect(SandboxConfigWriter.prototype.updateWorkspaceConfig).toHaveBeenCalledWith(join('/tmp/ws1', '.kaiden'), {
      skills: ['/path/to/skill'],
    });
  });

  test('emits agent-sandbox-update event', async () => {
    mockSdkListSandboxes();

    await manager.updateConfiguration('ws-1', { network: { mode: 'allow' } });

    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('throws when sandbox id is not found', async () => {
    mockSdkListSandboxes();

    await expect(manager.updateConfiguration('unknown-id', {})).rejects.toThrow(
      'sandbox "unknown-id" not found. Use "sandbox list" to see available sandboxes.',
    );
  });

  test('propagates errors from kdnCli.updateWorkspaceConfig', async () => {
    mockSdkListSandboxes();
    vi.mocked(SandboxConfigWriter.prototype.updateWorkspaceConfig).mockRejectedValue(new Error('permission denied'));

    await expect(manager.updateConfiguration('ws-1', {})).rejects.toThrow('permission denied');
  });

  test('writes to global directory for no-folder sandboxes', async () => {
    mockSdkListSandboxes();

    await manager.updateConfiguration('ws-2', { skills: ['/new/skill'] });

    expect(SandboxConfigWriter.prototype.updateWorkspaceConfig).toHaveBeenCalledWith(
      join('/mock/data/agent-workspaces', 'kaiden', 'test-sandbox-2'),
      {
        skills: ['/new/skill'],
      },
    );
    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });
});

interface MockExecSession {
  session: ExecInteractiveSession;
  pushEvent(event: { stream: 'stdout' | 'stderr'; data: Buffer }): void;
  end(exitCode?: number): void;
}

function createMockExecSession(): MockExecSession {
  type StreamEvent = { stream: 'stdout' | 'stderr'; data: Buffer } | { type: 'exit'; exitCode: number };
  const events: StreamEvent[] = [];
  let resolveNext: ((result: IteratorResult<StreamEvent>) => void) | undefined;
  let ended = false;
  let doneResolve!: (code: number) => void;
  const donePromise = new Promise<number>(r => {
    doneResolve = r;
  });

  const output: AsyncIterable<StreamEvent> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<StreamEvent>> {
          if (events.length > 0) {
            return Promise.resolve({ value: events.shift()!, done: false });
          }
          if (ended) {
            return Promise.resolve({ value: undefined as unknown as StreamEvent, done: true });
          }
          return new Promise(r => {
            resolveNext = r;
          });
        },
      };
    },
  };

  const session = {
    output,
    write: vi.fn(),
    resize: vi.fn(),
    close: vi.fn(),
    done: donePromise,
  } as unknown as ExecInteractiveSession;

  return {
    session,
    pushEvent(event: { stream: 'stdout' | 'stderr'; data: Buffer }): void {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = undefined;
        r({ value: event, done: false });
      } else {
        events.push(event);
      }
    },
    end(exitCode = 0): void {
      ended = true;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = undefined;
        r({ value: undefined as unknown as StreamEvent, done: true });
      }
      doneResolve(exitCode);
    },
  };
}

describe('shellInAgentWorkspace', () => {
  test('returns write, resize, and execSession', async () => {
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    const result = await manager.shellInAgentWorkspace('test-sandbox-1', 'kaiden', vi.fn(), vi.fn(), vi.fn());

    expect(result).toHaveProperty('write');
    expect(result).toHaveProperty('resize');
    expect(result).toHaveProperty('execSession');
    expect(result).toHaveProperty('abortController');
  });

  test('calls execInteractive with sandbox name', async () => {
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await manager.shellInAgentWorkspace('test-sandbox-1', 'kaiden', vi.fn(), vi.fn(), vi.fn());

    expect(sdkSandbox.execInteractive).toHaveBeenCalledWith(
      'test-sandbox-1',
      TEST_SHELL_COMMAND,
      expect.objectContaining({ tty: true }),
    );
  });

  test('write function forwards data to exec session', async () => {
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    const result = await manager.shellInAgentWorkspace('test-sandbox-1', 'kaiden', vi.fn(), vi.fn(), vi.fn());
    result.write('hello');

    expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('hello'));
  });

  test('resize function forwards dimensions to exec session', async () => {
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    const result = await manager.shellInAgentWorkspace('test-sandbox-1', 'kaiden', vi.fn(), vi.fn(), vi.fn());
    result.resize(120, 40);

    expect(mock.session.resize).toHaveBeenCalledWith(120, 40);
  });

  test('calls onData when exec session emits stdout', async () => {
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    const onData = vi.fn();
    await manager.shellInAgentWorkspace('test-sandbox-1', 'kaiden', onData, vi.fn(), vi.fn());

    mock.pushEvent({ stream: 'stdout', data: Buffer.from('output') });
    await vi.waitFor(() => expect(onData).toHaveBeenCalledWith('output'));
  });

  test('calls onEnd when exec session output ends', async () => {
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    const onEnd = vi.fn();
    await manager.shellInAgentWorkspace('test-sandbox-1', 'kaiden', vi.fn(), vi.fn(), onEnd);

    mock.end();
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());
  });
});

describe('dispose', () => {
  function createMockExecSessionForIpc(): ExecInteractiveSession {
    let resolveNext: ((result: IteratorResult<unknown>) => void) | undefined;
    const output: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<unknown>> {
            return new Promise(r => {
              resolveNext = r;
            });
          },
        };
      },
    };
    return {
      output,
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(() => {
        resolveNext?.({ value: undefined, done: true });
      }),
      done: new Promise<number>(() => {}),
    } as unknown as ExecInteractiveSession;
  }

  test('closes active terminal sessions', async () => {
    mockSdkListSandboxes();

    const mockSession = createMockExecSessionForIpc();
    sdkSandbox.execInteractive.mockResolvedValue(mockSession);

    const terminalHandler = vi.mocked(ipcHandle).mock.calls.find(call => call[0] === 'agent-sandbox:terminal')?.[1] as (
      _listener: unknown,
      id: string,
      onDataId: number,
    ) => Promise<number>;
    expect(terminalHandler).toBeDefined();

    await terminalHandler({}, 'ws-1', 1);

    manager.dispose();

    expect(mockSession.close).toHaveBeenCalled();
  });

  test('terminal IPC handler rejects when sandbox id is not found', async () => {
    mockSdkListSandboxes();

    const terminalHandler = vi.mocked(ipcHandle).mock.calls.find(call => call[0] === 'agent-sandbox:terminal')?.[1] as (
      _listener: unknown,
      id: string,
      onDataId: number,
    ) => Promise<number>;
    expect(terminalHandler).toBeDefined();

    await expect(terminalHandler({}, 'unknown-id', 1)).rejects.toThrow(
      'sandbox "unknown-id" not found. Use "sandbox list" to see available sandboxes.',
    );
  });

  test('does not send terminal data when webContents is destroyed', async () => {
    mockSdkListSandboxes();

    type StreamEvent = { stream: 'stdout' | 'stderr'; data: Buffer };
    const events: StreamEvent[] = [];
    let resolveNext: ((result: IteratorResult<StreamEvent>) => void) | undefined;
    let ended = false;
    const output: AsyncIterable<StreamEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<StreamEvent>> {
            if (events.length > 0) {
              return Promise.resolve({ value: events.shift()!, done: false });
            }
            if (ended) {
              return Promise.resolve({ value: undefined as unknown as StreamEvent, done: true });
            }
            return new Promise(r => {
              resolveNext = r;
            });
          },
        };
      },
    };
    const mockSession = {
      output,
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
      done: new Promise<number>(() => {}),
    } as unknown as ExecInteractiveSession;
    sdkSandbox.execInteractive.mockResolvedValue(mockSession);

    const terminalHandler = vi.mocked(ipcHandle).mock.calls.find(call => call[0] === 'agent-sandbox:terminal')?.[1] as (
      _listener: unknown,
      id: string,
      onDataId: number,
    ) => Promise<number>;

    await terminalHandler({}, 'ws-1', 1);

    vi.mocked(webContents.isDestroyed).mockReturnValue(true);

    const pushEvent = (event: StreamEvent): void => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = undefined;
        r({ value: event, done: false });
      } else {
        events.push(event);
      }
    };
    const endStream = (): void => {
      ended = true;
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = undefined;
        r({ value: undefined as unknown as StreamEvent, done: true });
      }
    };

    pushEvent({ stream: 'stdout', data: Buffer.from('some output') });
    await new Promise(r => setTimeout(r, 0));
    endStream();
    await new Promise(r => setTimeout(r, 0));

    expect(webContents.send).not.toHaveBeenCalled();
  });
});

describe('agent session lifecycle', () => {
  const SDK_REFS_WITH_AGENT: {
    id: string;
    name: string;
    phase: string;
    labels: Record<string, string>;
    resourceVersion: string;
  }[] = [
    {
      id: 'ws-agent',
      name: 'agent-sandbox',
      phase: 'ready',
      labels: { [AGENT_LABEL]: 'test-agent' },
      resourceVersion: '1',
    },
    { id: 'ws-no-label', name: 'no-label-sandbox', phase: 'ready', labels: {}, resourceVersion: '2' },
  ];

  const testAgent = {
    id: 'test-agent',
    name: 'Test Agent',
    description: '',
    command: '/usr/bin/agent start',
    destinationSkillsFolder: '~/.agent',
    supportsAddons: false,
  };

  function getIpcHandler<T>(channel: string): T {
    return vi.mocked(ipcHandle).mock.calls.find(call => call[0] === channel)![1] as unknown as T;
  }

  function getTerminalHandler(): (
    _listener: unknown,
    id: string,
    onDataId: number,
    kind?: 'agent' | 'shell',
  ) => Promise<number> {
    return getIpcHandler('agent-sandbox:terminal');
  }

  type NavigationDetails = { isMainFrame: boolean; isSameDocument: boolean };
  const MAIN_FRAME_RELOAD: NavigationDetails = { isMainFrame: true, isSameDocument: false };

  function getRendererNavigationListener(): (details: NavigationDetails) => void {
    const listener = (
      vi.mocked(webContents.on).mock.calls as unknown as [string, (details: NavigationDetails) => void][]
    ).find(call => call[0] === 'did-start-navigation')?.[1];
    expect(listener).toBeDefined();
    return listener!;
  }

  describe('create', () => {
    const mockAgent: Agent = {
      id: 'claude',
      name: 'Claude Code',
      description: 'Test agent',
      command: 'claude',
      configurationFiles: [],
      destinationSkillsFolder: '${HOME}/.claude/skills',
      async preWorkspaceStart(): Promise<void> {},
    };
    const options: AgentSandboxCreateOptions = {
      sourcePath: '/tmp/my-project',
      agent: 'claude',
      name: 'my-sandbox',
      model: 'ramalama::granite-4.6::',
      gateway: 'kaiden',
    };

    beforeEach(() => {
      vi.mocked(agentRegistry.getAgentRegistration).mockReturnValue(mockAgent);
      vi.mocked(readFile).mockRejectedValue(mockEnoent());
      vi.mocked(sdkSandbox.waitReady).mockResolvedValue({ id: 'ws-created', name: 'my-sandbox' });
    });

    test('starts the agent without any terminal attached', async () => {
      const mock = createMockExecSession();
      sdkSandbox.execInteractive.mockResolvedValue(mock.session);

      await manager.create(options);
      mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });

      expect(sdkSandbox.execInteractive).toHaveBeenCalledWith('my-sandbox', TEST_SHELL_COMMAND, expect.anything());
      await vi.waitFor(() => expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('claude\n')));
      expect(webContents.send).not.toHaveBeenCalledWith('agent-sandbox:terminal-onData', expect.anything(), '$ ');
    });

    test('succeeds even when the agent session cannot be started', async () => {
      sdkSandbox.execInteractive.mockRejectedValue(new Error('exec failed'));

      await expect(manager.create(options)).resolves.toEqual({ id: 'my-sandbox' });
    });

    test('terminal attaches to the running agent and replays its output', async () => {
      const mock = createMockExecSession();
      sdkSandbox.execInteractive.mockResolvedValue(mock.session);
      await manager.create(options);
      mock.pushEvent({ stream: 'stdout', data: Buffer.from('agent ready') });
      await vi.waitFor(() => expect(mock.session.write).toHaveBeenCalled());

      mockSdkListSandboxes([
        { id: 'ws-created', name: 'my-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' },
      ]);
      await getTerminalHandler()({}, 'ws-created', 10);

      expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
      expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, 'agent ready');
      expect(mock.session.write).toHaveBeenCalledTimes(1);
    });
  });

  test('shell terminal opens a plain shell without starting the agent', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await getTerminalHandler()({}, 'ws-agent', 10, 'shell');
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });

    await vi.waitFor(() => expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, '$ '));
    expect(sdkSandbox.execInteractive).toHaveBeenCalledWith('agent-sandbox', TEST_SHELL_COMMAND, expect.anything());
    expect(mock.session.write).not.toHaveBeenCalled();

    await getIpcHandler<(_l: unknown, id: number, content: string) => Promise<void>>('agent-sandbox:terminalSend')(
      {},
      10,
      'ls\n',
    );
    expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('ls\n'));
  });

  test('reopening a shell terminal reattaches to the same shell and replays its output', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await getTerminalHandler()({}, 'ws-agent', 10, 'shell');
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ls') });
    await vi.waitFor(() => expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, '$ ls'));
    await getIpcHandler<(_l: unknown, id: number) => Promise<void>>('agent-sandbox:terminalClose')({}, 10);

    await getTerminalHandler()({}, 'ws-agent', 11, 'shell');

    expect(mock.session.close).not.toHaveBeenCalled();
    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(webContents.send).toHaveBeenCalledWith(
        'agent-sandbox:terminal-onData',
        11,
        expect.stringContaining('$ ls'),
      ),
    );
  });

  test('a new agent terminal after a shell terminal still starts the agent session', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const shell = createMockExecSession();
    const agent = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValueOnce(shell.session).mockResolvedValueOnce(agent.session);

    await getTerminalHandler()({}, 'ws-agent', 10, 'shell');
    await getTerminalHandler()({}, 'ws-agent', 11);
    agent.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });

    await vi.waitFor(() => expect(agent.session.write).toHaveBeenCalledWith(Buffer.from('/usr/bin/agent start\n')));
    expect(shell.session.write).not.toHaveBeenCalled();
  });

  test('starts the agent when no session exists (e.g. after a restart)', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await getTerminalHandler()({}, 'ws-agent', 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });

    await vi.waitFor(() => expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('/usr/bin/agent start\n')));
    expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, '$ ');
  });

  test('executes agent command only once despite multiple data events', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await getTerminalHandler()({}, 'ws-agent', 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });
    await vi.waitFor(() => expect(mock.session.write).toHaveBeenCalled());
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('more output') });
    await new Promise(r => setTimeout(r, 0));

    expect(mock.session.write).toHaveBeenCalledTimes(1);
  });

  test('does not execute command when sandbox has no agent label', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await getTerminalHandler()({}, 'ws-no-label', 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });
    await new Promise(r => setTimeout(r, 0));

    expect(mock.session.write).not.toHaveBeenCalled();
    expect(agentRegistry.getAgent).not.toHaveBeenCalled();
  });

  test('does not execute command when agent has no command', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue({ ...testAgent, command: '' });
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    await getTerminalHandler()({}, 'ws-agent', 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });
    await new Promise(r => setTimeout(r, 0));

    expect(mock.session.write).not.toHaveBeenCalled();
  });

  test('close only detaches: the session keeps running and a new terminal reattaches to it', async () => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    const sendHandler =
      getIpcHandler<(_listener: unknown, onDataId: number, content: string) => Promise<void>>(
        'agent-sandbox:terminalSend',
      );
    const resizeHandler =
      getIpcHandler<(_listener: unknown, onDataId: number, width: number, height: number) => Promise<void>>(
        'agent-sandbox:terminalResize',
      );
    const closeHandler =
      getIpcHandler<(_listener: unknown, onDataId: number) => Promise<void>>('agent-sandbox:terminalClose');

    await getTerminalHandler()({}, 'ws-1', 10);
    await sendHandler({}, 10, 'hello');
    await resizeHandler({}, 10, 120, 40);
    await closeHandler({}, 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('while detached') });
    await new Promise(r => setTimeout(r, 0));

    expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('hello'));
    expect(mock.session.resize).toHaveBeenCalledWith(120, 40);
    expect(mock.session.close).not.toHaveBeenCalled();
    expect(webContents.send).not.toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, 'while detached');

    await getTerminalHandler()({}, 'ws-1', 11);

    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
    expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onData', 11, 'while detached');
  });

  test('starts a new session once the previous one has ended', async () => {
    mockSdkListSandboxes();
    const first = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(first.session);
    await getTerminalHandler()({}, 'ws-1', 10);

    first.end();
    await vi.waitFor(() => expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onEnd', 10));

    const second = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(second.session);
    await getTerminalHandler()({}, 'ws-1', 11);

    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(2);
  });

  test('replays the current screen instead of the raw output', async () => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-1', 10);
    await getIpcHandler<(_listener: unknown, onDataId: number) => Promise<void>>('agent-sandbox:terminalClose')({}, 10);

    // an escape sequence split across chunks, then a screen clear
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('old \x1b[3') });
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('1mred') });
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('\x1b[0m\x1b[2J\x1b[Hclean') });
    await new Promise(r => setTimeout(r, 0));
    await getTerminalHandler()({}, 'ws-1', 11);

    const replay = vi
      .mocked(webContents.send)
      .mock.calls.find(call => call[0] === 'agent-sandbox:terminal-onData' && call[1] === 11)?.[2] as string;
    expect(replay).toContain('clean');
    expect(replay).not.toContain('red');
  });

  test('deleting a sandbox by name closes its session', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-agent', 10);

    await manager.deleteOpenshellSandbox('agent-sandbox', 'kaiden');

    expect(mock.session.close).toHaveBeenCalled();
  });

  test('stopping a sandbox closes its session', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-agent', 10);
    vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue({
      sandbox: sdkSandbox,
      raw: { stopSandbox: vi.fn().mockResolvedValue({}) },
    } as never);

    await manager.stopOpenshellSandbox('agent-sandbox', 'kaiden');

    expect(mock.session.close).toHaveBeenCalled();
  });

  test('a failed stop keeps the session open', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-agent', 10);
    vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue({
      sandbox: sdkSandbox,
      raw: { stopSandbox: vi.fn().mockRejectedValue(new Error('stop failed')) },
    } as never);

    await expect(manager.stopOpenshellSandbox('agent-sandbox', 'kaiden')).rejects.toThrow('stop failed');

    expect(mock.session.close).not.toHaveBeenCalled();
  });

  test('starting a sandbox keeps its session open', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-agent', 10);
    vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue({
      sandbox: sdkSandbox,
      raw: { startSandbox: vi.fn().mockResolvedValue({}) },
    } as never);

    await manager.startOpenshellSandbox('agent-sandbox', 'kaiden');

    expect(mock.session.close).not.toHaveBeenCalled();
  });

  test('starts agents of ready sandboxes when the gateway starts', async () => {
    mockSdkListSandboxes([
      ...SDK_REFS_WITH_AGENT,
      {
        id: 'ws-stopped',
        name: 'stopped',
        phase: 'stopped',
        labels: { [AGENT_LABEL]: 'test-agent' },
        resourceVersion: '3',
      },
    ]);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);

    gatewayStartCallback!();
    await vi.waitFor(() => expect(sdkSandbox.execInteractive).toHaveBeenCalled());
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('$ ') });

    await vi.waitFor(() => expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('/usr/bin/agent start\n')));
    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
    expect(sdkSandbox.execInteractive).toHaveBeenCalledWith('agent-sandbox', TEST_SHELL_COMMAND, expect.anything());

    // a terminal opened meanwhile attaches to the same session
    await getTerminalHandler()({}, 'ws-agent', 10);
    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
  });

  test('concurrent starts of the same sandbox share one session', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);

    await Promise.all([getTerminalHandler()({}, 'ws-agent', 10), getTerminalHandler()({}, 'ws-agent', 11)]);

    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
  });

  test('attachAgentTerminal shares the session opened by the UI and only detaches', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-agent', 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('before attach') });
    await new Promise(r => setTimeout(r, 0));

    const onData = vi.fn();
    const onEnd = vi.fn();
    const terminal = await manager.attachAgentTerminal('agent-sandbox', undefined, { onData, onEnd });
    await vi.waitFor(() => expect(onData).toHaveBeenCalledWith(expect.stringContaining('before attach')));
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('live') });
    await vi.waitFor(() => expect(onData).toHaveBeenLastCalledWith('live'));
    terminal.write('hi');
    terminal.detach();

    expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1);
    expect(mock.session.write).toHaveBeenCalledWith(Buffer.from('hi'));
    expect(mock.session.close).not.toHaveBeenCalled();

    mock.end();
    await vi.waitFor(() => expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onEnd', 10));
    expect(onEnd).not.toHaveBeenCalled();
  });

  test('attachAgentTerminal rejects an unknown sandbox', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);

    await expect(
      manager.attachAgentTerminal('unknown', undefined, { onData: vi.fn(), onEnd: vi.fn() }),
    ).rejects.toThrow('sandbox "unknown" not found');
  });

  test('forwards output that arrives between attach and the snapshot, after the snapshot', async () => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-1', 10);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('before') });
    await new Promise(r => setTimeout(r, 0));
    await getIpcHandler<(_listener: unknown, onDataId: number) => Promise<void>>('agent-sandbox:terminalClose')({}, 10);
    vi.mocked(webContents.send).mockClear();

    // the snapshot is taken on a later tick: this chunk lands in the window between attach and snapshot
    await getTerminalHandler()({}, 'ws-1', 11);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('during') });
    await new Promise(r => setTimeout(r, 0));

    const sent = vi
      .mocked(webContents.send)
      .mock.calls.filter(call => call[0] === 'agent-sandbox:terminal-onData' && call[1] === 11)
      .map(call => call[2] as string);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain('before');
    expect(sent[0]).not.toContain('during');
    expect(sent[1]).toBe('during');
  });

  test('a stale renderer id is detached when the id is reused after a renderer reload', async () => {
    mockSdkListSandboxes();
    const first = createMockExecSession();
    const second = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValueOnce(first.session).mockResolvedValueOnce(second.session);
    const sendHandler =
      getIpcHandler<(_listener: unknown, onDataId: number, content: string) => Promise<void>>(
        'agent-sandbox:terminalSend',
      );

    await getTerminalHandler()({}, 'ws-1', 3);
    await getTerminalHandler()({}, 'ws-2', 3);
    await sendHandler({}, 3, 'x');
    first.pushEvent({ stream: 'stdout', data: Buffer.from('from ws-1') });
    await new Promise(r => setTimeout(r, 0));

    expect(first.session.write).not.toHaveBeenCalled();
    expect(second.session.write).toHaveBeenCalledWith(Buffer.from('x'));
    expect(webContents.send).not.toHaveBeenCalledWith('agent-sandbox:terminal-onData', 3, 'from ws-1');
  });

  test('a renderer reload detaches every renderer terminal but keeps the agents running', async () => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-1', 10);
    const onLoading = getRendererNavigationListener();

    onLoading(MAIN_FRAME_RELOAD);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('after reload') });
    await new Promise(r => setTimeout(r, 0));

    expect(mock.session.close).not.toHaveBeenCalled();
    expect(webContents.send).not.toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, 'after reload');
  });

  test.each([
    ['a subframe navigation', { isMainFrame: false, isSameDocument: false }],
    ['an in-page navigation', { isMainFrame: true, isSameDocument: true }],
  ] as const)('%s keeps renderer terminals attached', async (_label, details) => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    await getTerminalHandler()({}, 'ws-1', 10);

    getRendererNavigationListener()(details);
    mock.pushEvent({ stream: 'stdout', data: Buffer.from('still here') });
    await new Promise(r => setTimeout(r, 0));

    expect(webContents.send).toHaveBeenCalledWith('agent-sandbox:terminal-onData', 10, 'still here');
  });

  test('attaching after the session ended does not hang and reports the end', async () => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    sdkSandbox.execInteractive.mockResolvedValue(mock.session);
    // the session ends before the renderer can attach to it
    sdkSandbox.execInteractive.mockImplementation(async () => {
      queueMicrotask(() => mock.end());
      return mock.session;
    });

    await expect(getTerminalHandler()({}, 'ws-1', 10)).rejects.toThrow('ended before it could be used');
  });

  test('disposes the headless screen when the shell exec fails', async () => {
    mockSdkListSandboxes();
    const disposeSpy = vi.spyOn(HeadlessTerminal.prototype, 'dispose');
    sdkSandbox.execInteractive.mockRejectedValue(new Error('exec failed'));

    await expect(getTerminalHandler()({}, 'ws-1', 10)).rejects.toThrow('exec failed');

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    disposeSpy.mockRestore();
  });

  test('a terminal request from a reloaded renderer does not replace the new renderer attachment', async () => {
    mockSdkListSandboxes();
    const first = createMockExecSession();
    const second = createMockExecSession();
    let resolveFirst: (session: ExecInteractiveSession) => void = () => {};
    sdkSandbox.execInteractive
      .mockImplementationOnce(() => new Promise<ExecInteractiveSession>(resolve => (resolveFirst = resolve)))
      .mockResolvedValueOnce(second.session);
    const onLoading = getRendererNavigationListener();
    const sendHandler =
      getIpcHandler<(_listener: unknown, onDataId: number, content: string) => Promise<void>>(
        'agent-sandbox:terminalSend',
      );

    // the old renderer asks for ws-1 with id 3, then reloads while the start is still pending
    const stale = getTerminalHandler()({}, 'ws-1', 3);
    await vi.waitFor(() => expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1));
    onLoading(MAIN_FRAME_RELOAD);
    // the new renderer reuses id 3 for ws-2
    await getTerminalHandler()({}, 'ws-2', 3);
    resolveFirst(first.session);
    await stale;

    await sendHandler({}, 3, 'x');
    first.pushEvent({ stream: 'stdout', data: Buffer.from('from ws-1') });
    await new Promise(r => setTimeout(r, 0));

    expect(second.session.write).toHaveBeenCalledWith(Buffer.from('x'));
    expect(first.session.write).not.toHaveBeenCalled();
    expect(webContents.send).not.toHaveBeenCalledWith('agent-sandbox:terminal-onData', 3, 'from ws-1');
  });

  test('disposing the manager cancels a pending agent start', async () => {
    mockSdkListSandboxes();
    const mock = createMockExecSession();
    let resolveExec: (session: ExecInteractiveSession) => void = () => {};
    sdkSandbox.execInteractive.mockImplementation(
      () => new Promise<ExecInteractiveSession>(resolve => (resolveExec = resolve)),
    );

    const pending = getTerminalHandler()({}, 'ws-1', 10);
    await vi.waitFor(() => expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1));
    manager.dispose();
    resolveExec(mock.session);

    await expect(pending).rejects.toThrow('was cancelled');
    expect(mock.session.close).toHaveBeenCalled();
  });

  test('deleting a sandbox cancels a pending agent start', async () => {
    mockSdkListSandboxes(SDK_REFS_WITH_AGENT);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const mock = createMockExecSession();
    let resolveExec: (session: ExecInteractiveSession) => void = () => {};
    sdkSandbox.execInteractive.mockImplementation(
      () => new Promise<ExecInteractiveSession>(resolve => (resolveExec = resolve)),
    );

    const pending = getTerminalHandler()({}, 'ws-agent', 10);
    await vi.waitFor(() => expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(1));
    await manager.deleteOpenshellSandbox('agent-sandbox', 'kaiden');
    resolveExec(mock.session);

    await expect(pending).rejects.toThrow('was cancelled');
    expect(mock.session.close).toHaveBeenCalled();
  });

  test('gateway start launches agents of all ready sandboxes concurrently', async () => {
    mockSdkListSandboxes([
      ...SDK_REFS_WITH_AGENT,
      {
        id: 'ws-agent-2',
        name: 'agent-sandbox-2',
        phase: 'ready',
        labels: { [AGENT_LABEL]: 'test-agent' },
        resourceVersion: '4',
      },
    ]);
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(testAgent);
    const pendingExecs: Array<(session: ExecInteractiveSession) => void> = [];
    sdkSandbox.execInteractive.mockImplementation(
      () => new Promise<ExecInteractiveSession>(resolve => pendingExecs.push(resolve)),
    );

    gatewayStartCallback!();
    await vi.waitFor(() => expect(sdkSandbox.execInteractive).toHaveBeenCalledTimes(2));

    for (const resolve of pendingExecs) resolve(createMockExecSession().session);
  });
});

describe('encodeWorkspaceLabels', () => {
  test('returns single label for short paths', () => {
    const labels = encodeWorkspaceLabels('/tmp/my-project');
    expect(Object.keys(labels)).toEqual(['ai.openkaiden.kaiden.workspace']);
    expect(labels['ai.openkaiden.kaiden.workspace']!.length).toBeLessThanOrEqual(63);
  });

  test('splits into indexed labels for long paths', () => {
    const longPath = '/Users/fbricon/Dev/souk/ideas/stock-trading-ai/backend';
    const labels = encodeWorkspaceLabels(longPath);
    expect(labels['ai.openkaiden.kaiden.workspace']).toBeUndefined();
    expect(labels['ai.openkaiden.kaiden.workspace.0']).toBeDefined();
    expect(labels['ai.openkaiden.kaiden.workspace.1']).toBeDefined();
    for (const value of Object.values(labels)) {
      expect(value.length).toBeLessThanOrEqual(63);
    }
  });

  test('uses the given label key instead of the sandbox label', () => {
    const labels = encodeWorkspaceLabels('my-project', TEMPLATE_LABEL);
    expect(labels).toEqual({ [TEMPLATE_LABEL]: Buffer.from('my-project').toString('base64url') });
  });

  test('splits into indexed labels under the given label key for long values', () => {
    const labels = encodeWorkspaceLabels(
      'A very long project name that exceeds the sixty-three character limit',
      TEMPLATE_LABEL,
    );
    expect(Object.keys(labels)).toEqual([`${TEMPLATE_LABEL}.0`, `${TEMPLATE_LABEL}.1`]);
  });
});

describe('decodeWorkspaceLabels', () => {
  test('round-trips a short path', () => {
    const path = '/tmp/my-project';
    expect(decodeWorkspaceLabels(encodeWorkspaceLabels(path))).toBe(path);
  });

  test('round-trips a long path', () => {
    const path = '/Users/fbricon/Dev/souk/ideas/stock-trading-ai/backend';
    expect(decodeWorkspaceLabels(encodeWorkspaceLabels(path))).toBe(path);
  });

  test('returns undefined when no matching labels exist', () => {
    expect(decodeWorkspaceLabels({ unrelated: 'value' })).toBeUndefined();
  });

  test('returns undefined for non-numeric chunk suffixes', () => {
    expect(decodeWorkspaceLabels({ 'ai.openkaiden.kaiden.workspace.foo': 'abc' })).toBeUndefined();
  });

  test('returns undefined for non-contiguous chunk indices', () => {
    expect(
      decodeWorkspaceLabels({
        'ai.openkaiden.kaiden.workspace.0': 'abc',
        'ai.openkaiden.kaiden.workspace.2': 'def',
      }),
    ).toBeUndefined();
  });

  test('round-trips a long value under the given label key', () => {
    const value = 'A very long project name that exceeds the sixty-three character limit';
    expect(decodeWorkspaceLabels(encodeWorkspaceLabels(value, TEMPLATE_LABEL), TEMPLATE_LABEL)).toBe(value);
  });

  test('ignores sandbox labels when decoding another label key', () => {
    expect(decodeWorkspaceLabels(encodeWorkspaceLabels('/tmp/my-project'), TEMPLATE_LABEL)).toBeUndefined();
  });
});

describe('stopOpenshellGateway', () => {
  test('refreshes sandbox rows only after the gateway state refresh completes', async () => {
    const refresh = Promise.withResolvers<void>();
    vi.mocked(openshellGatewayStateManager.refresh).mockReturnValue(refresh.promise);
    const stopping = manager.stopOpenshellGateway('local-dev');
    await vi.waitFor(() => expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce());
    expect(apiSender.send).not.toHaveBeenCalledWith('agent-sandbox-update');
    refresh.resolve();
    await stopping;
    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('stops a gateway and refreshes its state', async () => {
    await manager.stopOpenshellGateway('local-dev');
    expect(openshellGateway.stopManagedGateway).toHaveBeenCalledWith('local-dev');
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test.each([new Error('stop failed'), 'stop failed'])('reports gateway stop failures: %s', async cause => {
    vi.mocked(openshellGateway.stopManagedGateway).mockRejectedValue(cause);
    await expect(manager.stopOpenshellGateway('local-dev')).rejects.toMatchObject({
      message: 'Failed to stop gateway "local-dev": stop failed',
      cause,
    });
    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toBe('Failed to stop gateway "local-dev": stop failed');
    expect(mockTask.state).toBe('completed');
    expect(openshellGatewayStateManager.refresh).not.toHaveBeenCalled();
    expect(apiSender.send).not.toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('stop IPC handler forwards the gateway name', async () => {
    const handler = vi
      .mocked(ipcHandle)
      .mock.calls.find(([channel]) => channel === 'agent-sandbox:stopOpenshellGateway')?.[1];
    assert(handler);
    const event: IpcMainInvokeEvent = {
      sender: webContents,
      senderFrame: webContents.mainFrame,
      processId: 1,
      frameId: 1,
      type: 'frame',
      defaultPrevented: false,
      preventDefault: vi.fn(),
    };
    await handler(event, 'local-dev');
    expect(openshellGateway.stopManagedGateway).toHaveBeenCalledWith('local-dev');
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test.each([
    new Error('refresh failed'),
    'refresh failed',
  ])('reports refresh failure separately and updates sandbox rows after successfully stopping a gateway: %s', async cause => {
    vi.mocked(openshellGatewayStateManager.refresh).mockRejectedValue(cause);
    await expect(manager.stopOpenshellGateway('local-dev')).rejects.toMatchObject({
      message: 'Gateway "local-dev" stopped, but failed to refresh gateway state: refresh failed',
      cause,
    });
    expect(openshellGateway.stopManagedGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(apiSender.send).toHaveBeenCalledExactlyOnceWith('agent-sandbox-update');
    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toBe('Gateway "local-dev" stopped, but failed to refresh gateway state: refresh failed');
    expect(mockTask.state).toBe('completed');
  });
});

describe('startOpenshellGateway', () => {
  test('refreshes sandbox rows only after the gateway state refresh completes', async () => {
    const refresh = Promise.withResolvers<void>();
    vi.mocked(openshellGatewayStateManager.refresh).mockReturnValue(refresh.promise);
    const starting = manager.startOpenshellGateway('local-dev');
    await vi.waitFor(() => expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce());
    expect(apiSender.send).not.toHaveBeenCalledWith('agent-sandbox-update');
    refresh.resolve();
    await starting;
    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('starts a gateway and refreshes its state', async () => {
    await manager.startOpenshellGateway('local-dev');
    expect(openshellGateway.startManagedGateway).toHaveBeenCalledWith('local-dev');
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test.each([new Error('start failed'), 'start failed'])('reports gateway start failures: %s', async cause => {
    vi.mocked(openshellGateway.startManagedGateway).mockRejectedValue(cause);
    await expect(manager.startOpenshellGateway('local-dev')).rejects.toMatchObject({
      message: 'Failed to start gateway "local-dev": start failed',
      cause,
    });
    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toBe('Failed to start gateway "local-dev": start failed');
    expect(mockTask.state).toBe('completed');
    expect(openshellGatewayStateManager.refresh).not.toHaveBeenCalled();
    expect(apiSender.send).not.toHaveBeenCalledWith('agent-sandbox-update');
  });

  test('start IPC handler forwards the gateway name', async () => {
    const handler = vi
      .mocked(ipcHandle)
      .mock.calls.find(([channel]) => channel === 'agent-sandbox:startOpenshellGateway')?.[1];
    assert(handler);
    const event: IpcMainInvokeEvent = {
      sender: webContents,
      senderFrame: webContents.mainFrame,
      processId: 1,
      frameId: 1,
      type: 'frame',
      defaultPrevented: false,
      preventDefault: vi.fn(),
    };
    await handler(event, 'local-dev');
    expect(openshellGateway.startManagedGateway).toHaveBeenCalledWith('local-dev');
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test.each([
    new Error('refresh failed'),
    'refresh failed',
  ])('reports refresh failure separately and updates sandbox rows after successfully starting a gateway: %s', async cause => {
    vi.mocked(openshellGatewayStateManager.refresh).mockRejectedValue(cause);
    await expect(manager.startOpenshellGateway('local-dev')).rejects.toMatchObject({
      message: 'Gateway "local-dev" started, but failed to refresh gateway state: refresh failed',
      cause,
    });
    expect(openshellGateway.startManagedGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(apiSender.send).toHaveBeenCalledExactlyOnceWith('agent-sandbox-update');
    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toBe('Gateway "local-dev" started, but failed to refresh gateway state: refresh failed');
    expect(mockTask.state).toBe('completed');
  });
});

describe('deleteOpenshellGateway', () => {
  beforeEach(() => {
    vi.mocked(openshellGateway.deleteManagedGateway).mockResolvedValue({ ownedByKaiden: true });
  });

  test('deletes the gateway, its sandbox configs and cached client, then refreshes its state', async () => {
    await manager.deleteOpenshellGateway('local-dev');

    expect(openshellGateway.deleteManagedGateway).toHaveBeenCalledExactlyOnceWith('local-dev');
    expect(openshellSdkClientManager.invalidate).toHaveBeenCalledExactlyOnceWith('local-dev');
    expect(rm).toHaveBeenCalledExactlyOnceWith(join('/mock/data/agent-workspaces', 'local-dev'), {
      recursive: true,
      force: true,
    });
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(apiSender.send).toHaveBeenCalledWith('agent-sandbox-update');
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test('keeps the sandbox configs of a referenced gateway, whose sandboxes are not deleted', async () => {
    vi.mocked(openshellGateway.deleteManagedGateway).mockResolvedValue({ ownedByKaiden: false });

    await manager.deleteOpenshellGateway('remote');

    expect(openshellSdkClientManager.invalidate).toHaveBeenCalledExactlyOnceWith('remote');
    expect(rm).not.toHaveBeenCalled();
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(mockTask.status).toBe('success');
  });

  test.each([
    new Error('delete failed'),
    'delete failed',
  ])('reports gateway delete failures and still refreshes the state: %s', async cause => {
    vi.mocked(openshellGateway.deleteManagedGateway).mockRejectedValue(cause);

    await expect(manager.deleteOpenshellGateway('local-dev')).rejects.toMatchObject({
      message: 'Failed to delete gateway "local-dev": delete failed',
      cause,
    });

    expect(rm).not.toHaveBeenCalled();
    expect(openshellSdkClientManager.invalidate).not.toHaveBeenCalled();
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(apiSender.send).toHaveBeenCalledExactlyOnceWith('agent-sandbox-update');
    expect(mockTask.status).toBe('failure');
    expect(mockTask.error).toBe('Failed to delete gateway "local-dev": delete failed');
    expect(mockTask.state).toBe('completed');
  });

  test('reports the delete as successful when the sandbox settings cannot be removed', async () => {
    const cause = new Error('EACCES');
    vi.mocked(rm).mockRejectedValue(cause);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await manager.deleteOpenshellGateway('local-dev');

    expect(warn).toHaveBeenCalledWith('Failed to remove the sandbox settings of deleted gateway "local-dev":', cause);
    expect(openshellGatewayStateManager.refresh).toHaveBeenCalledOnce();
    expect(apiSender.send).toHaveBeenCalledExactlyOnceWith('agent-sandbox-update');
    expect(mockTask.status).toBe('success');
    expect(mockTask.state).toBe('completed');
  });

  test.each([
    { case: 'a deleted gateway', deleteError: undefined },
    { case: 'a failed delete', deleteError: new Error('delete failed') },
  ])('logs a failed state refresh after $case and still updates the UI', async ({ deleteError }) => {
    if (deleteError) {
      vi.mocked(openshellGateway.deleteManagedGateway).mockRejectedValue(deleteError);
    }
    const refreshError = new Error('refresh failed');
    vi.mocked(openshellGatewayStateManager.refresh).mockRejectedValue(refreshError);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const deleting = manager.deleteOpenshellGateway('local-dev');
    if (deleteError) {
      // The refresh failure does not hide the delete failure.
      await expect(deleting).rejects.toThrow('Failed to delete gateway "local-dev": delete failed');
    } else {
      await deleting;
    }

    expect(error).toHaveBeenCalledWith(
      'Failed to refresh gateway state after deleting gateway "local-dev":',
      refreshError,
    );
    expect(apiSender.send).toHaveBeenCalledExactlyOnceWith('agent-sandbox-update');
    expect(mockTask.status).toBe(deleteError ? 'failure' : 'success');
    expect(mockTask.state).toBe('completed');
  });

  test('delete IPC handler forwards the gateway name', async () => {
    const handler = vi
      .mocked(ipcHandle)
      .mock.calls.find(([channel]) => channel === 'agent-sandbox:deleteOpenshellGateway')?.[1];
    assert(handler);
    const event: IpcMainInvokeEvent = {
      sender: webContents,
      senderFrame: webContents.mainFrame,
      processId: 1,
      frameId: 1,
      type: 'frame',
      defaultPrevented: false,
      preventDefault: vi.fn(),
    };

    await handler(event, 'local-dev');

    expect(openshellGateway.deleteManagedGateway).toHaveBeenCalledWith('local-dev');
    expect(mockTask.status).toBe('success');
  });
});
