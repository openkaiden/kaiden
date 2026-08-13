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

import type { Stats } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { OpenAICompatibleProvider } from '@ai-sdk/openai-compatible';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ExtensionContext, Provider } from '@openkaiden/api';
import { net } from '@openkaiden/api';
import type { ContainerExtensionAPI } from '@openkaiden/container-extension-api';
import { Container } from 'inversify';
import { assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { stringify } from 'yaml';

import { type RouterConfig, RouterConfigSchema } from '/@/api/router-config-schema';
import { SemanticRouterImage, SemanticRouterLabel } from '/@/api/semantic-router-container-info';
import { ContainerFinder } from '/@/helper/container-finder';
import { ImageHelper } from '/@/helper/image-helper';
import { NetworkHelper } from '/@/helper/network-helper';
import { RouterConfigGenerator } from '/@/helper/router-config-generator';
import { SemanticRouterConfigParser } from '/@/helper/semantic-router-config-parser';
import { ContainerExtensionAPISymbol, ExtensionContextSymbol, VllmSemanticRouterProvider } from '/@/inject/symbol';

import { SemanticRouterContainerManager } from './semantic-router-container-manager';

vi.mock(import('@ai-sdk/openai-compatible'));
vi.mock(import('node:fs/promises'));
vi.mock(import('/@/helper/network-helper'));
vi.mock(import('/@/helper/semantic-router-config-parser'));
vi.mock(import('/@/helper/router-config-generator'));
vi.mock(import('/@/helper/image-helper'));

const connectionDisposable = { dispose: vi.fn() };
const factoryDisposable = { dispose: vi.fn() };
const endpointsSubscription = { dispose: vi.fn() };
const containersSubscription = { dispose: vi.fn() };

const routerStartMock = vi.fn();
const routerStopMock = vi.fn();
const routerRemoveMock = vi.fn();

const routerContainerMock = {
  id: 'router-container-id',
  start: routerStartMock,
  stop: routerStopMock,
  remove: routerRemoveMock,
};

const dockerodeMock = {
  createContainer: vi.fn(),
  listContainers: vi.fn(),
  getContainer: vi.fn(),
};

const providerMock: Provider = {
  setSemanticRouterConnectionFactory: vi.fn(),
  registerInferenceProviderConnection: vi.fn(),
} as unknown as Provider;

const containerExtensionAPIMock: ContainerExtensionAPI = {
  getEndpoints: vi.fn().mockReturnValue([{ path: '/var/run/docker.sock', dockerode: dockerodeMock }]),
  onEndpointsChanged: vi.fn(),
  onContainersChanged: vi.fn(),
} as unknown as ContainerExtensionAPI;

const STORAGE_PATH = path.join(path.sep, 'tmp', 'test-storage');
const extensionContextMock: ExtensionContext = {
  storagePath: STORAGE_PATH,
} as unknown as ExtensionContext;

const ROUTER_CONFIG_PATH = path.join(STORAGE_PATH, 'configs', 'my-router', 'config.yaml');
const GENERATED_ROUTER_CONFIG = 'generated router config';

// the configuration Kaiden passes to the factory
const defaultConfig = {
  name: 'my-router',
  // port 0: a free port is picked
  listeners: [{ address: '127.0.0.1', port: 0 }],
  routing: {
    keywords: [],
    decisions: [
      {
        name: 'default-decision',
        priority: 1,
        rules: [
          {
            operator: 'AND',
            conditions: [],
            modelRefs: [{ modelId: 'gpt-4', url: 'http://localhost:8000', useReasoning: false }],
          },
        ],
      },
    ],
  },
};

const PARSED_CONFIG: RouterConfig = RouterConfigSchema.parse(defaultConfig);

type RegisteredConnection = Parameters<typeof providerMock.registerInferenceProviderConnection>[0];

describe('SemanticRouterContainerManager', () => {
  let manager: SemanticRouterContainerManager;

  beforeEach(async () => {
    vi.resetAllMocks();

    vi.mocked(providerMock.setSemanticRouterConnectionFactory).mockReturnValue(factoryDisposable);
    vi.mocked(providerMock.registerInferenceProviderConnection).mockReturnValue(connectionDisposable);
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([
      { path: '/var/run/docker.sock', dockerode: dockerodeMock } as never,
    ]);
    vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mockReturnValue(endpointsSubscription);
    vi.mocked(containerExtensionAPIMock.onContainersChanged).mockReturnValue(containersSubscription);
    dockerodeMock.listContainers.mockResolvedValue([]);
    dockerodeMock.createContainer.mockResolvedValue(routerContainerMock);
    dockerodeMock.getContainer.mockReturnValue(routerContainerMock);
    routerStartMock.mockResolvedValue(undefined);
    routerStopMock.mockResolvedValue(undefined);
    routerRemoveMock.mockResolvedValue(undefined);
    // like the real implementation: 50001 when picking a free port, the requested port when it is free
    vi.mocked(net.getFreePort).mockImplementation(port => Promise.resolve(port === 0 ? 50001 : port));
    vi.mocked(SemanticRouterConfigParser.prototype.parseConfig).mockReturnValue(PARSED_CONFIG);
    vi.mocked(RouterConfigGenerator.prototype.generate).mockReturnValue(GENERATED_ROUTER_CONFIG);
    vi.mocked(ImageHelper.prototype.ensureImage).mockResolvedValue(undefined);
    vi.mocked(NetworkHelper.prototype.waitForHttpOk).mockResolvedValue(undefined);

    const container = new Container();
    container.bind(SemanticRouterContainerManager).toSelf();
    container.bind(ContainerFinder).toSelf();
    container.bind(NetworkHelper).toSelf();
    container.bind(SemanticRouterConfigParser).toSelf();
    container.bind(RouterConfigGenerator).toSelf();
    container.bind(ImageHelper).toSelf();
    container.bind(VllmSemanticRouterProvider).toConstantValue(providerMock);
    container.bind(ContainerExtensionAPISymbol).toConstantValue(containerExtensionAPIMock);
    container.bind(ExtensionContextSymbol).toConstantValue(extensionContextMock);
    manager = await container.getAsync(SemanticRouterContainerManager);
  });

  async function createConnection(name = 'my-router'): Promise<RegisteredConnection> {
    vi.mocked(createOpenAICompatible).mockReturnValueOnce({} as unknown as OpenAICompatibleProvider);
    await manager.create({ name, config: stringify(defaultConfig) });
    const connection = vi.mocked(providerMock.registerInferenceProviderConnection).mock.calls[0]?.[0];
    assert(connection?.lifecycle);
    return connection;
  }

  test('init registers semantic router factory', async () => {
    await manager.init();

    expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vllm' }),
    );
  });

  test('init does not register the factory when no endpoint is available', async () => {
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);

    await manager.init();

    expect(containerExtensionAPIMock.onEndpointsChanged).toHaveBeenCalled();
    expect(providerMock.setSemanticRouterConnectionFactory).not.toHaveBeenCalled();
  });

  test('registers the factory when endpoints appear', async () => {
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);
    await manager.init();
    const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
    assert(listener);

    listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

    expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledOnce();
    expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vllm' }),
    );
  });

  test('does not register the factory twice when endpoints change but remain available', async () => {
    await manager.init();
    const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
    assert(listener);

    listener([{ path: '/var/run/other.sock', dockerode: dockerodeMock } as never]);

    expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledOnce();
    expect(factoryDisposable.dispose).not.toHaveBeenCalled();
  });

  test('unregisters the factory when no endpoint remains and registers it again when one comes back', async () => {
    await manager.init();
    const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
    assert(listener);

    listener([]);

    expect(factoryDisposable.dispose).toHaveBeenCalledOnce();

    listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

    expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledTimes(2);
  });

  describe('existing containers discovery', () => {
    const routerInspectMock = vi.fn();

    function existingContainers(state: string, name = 'existing'): unknown[] {
      return [
        {
          Id: 'existing-router',
          Labels: { [SemanticRouterLabel.NAME]: name, [SemanticRouterLabel.ROLE]: 'router' },
          State: state,
        },
        { Id: 'unrelated', Labels: {}, State: 'running' },
      ];
    }

    beforeEach(() => {
      dockerodeMock.getContainer.mockReturnValue({ ...routerContainerMock, inspect: routerInspectMock });
      routerInspectMock.mockResolvedValue({ HostConfig: { PortBindings: { '8899/tcp': [{ HostPort: '8888' }] } } });
      vi.mocked(stat).mockResolvedValue({ isDirectory: () => true } as Stats);
    });

    test.each([
      ['running', 'started'],
      ['exited', 'stopped'],
    ])('init registers an existing %s container as a %s connection', async (state, status) => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers(state));

      await manager.init();

      expect(dockerodeMock.listContainers).toHaveBeenCalledWith({ all: true });
      expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledOnce();
      expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
        1,
        expect.toSatisfy(registeredConnection => {
          expect(registeredConnection.id).toBe('existing');
          expect(registeredConnection.name).toBe('existing');
          expect(registeredConnection.endpoint).toBe('http://localhost:8888/v1');
          expect(registeredConnection.status()).toBe(status);
          return true;
        }),
      );
    });

    test('uses the listener address of a discovered router for its endpoint', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      routerInspectMock.mockResolvedValue({
        HostConfig: { PortBindings: { '8899/tcp': [{ HostIp: '192.168.1.10', HostPort: '8899' }] } },
      });

      await manager.init();

      expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ endpoint: 'http://192.168.1.10:8899/v1' }),
      );
    });

    test('init does not look for existing containers when no endpoint is available', async () => {
      vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);

      await manager.init();

      expect(dockerodeMock.listContainers).not.toHaveBeenCalled();
    });

    test('registers existing containers when endpoints appear', async () => {
      vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      await manager.init();
      const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
      assert(listener);

      listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

      await vi.waitFor(() => expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledOnce());
    });

    test('does not register an existing connection twice when endpoints change but its engine remains', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      await manager.init();
      const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
      assert(listener);

      listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

      await vi.waitFor(() => expect(dockerodeMock.listContainers).toHaveBeenCalledTimes(2));
      expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledOnce();
      expect(connectionDisposable.dispose).not.toHaveBeenCalled();
    });

    test('registers a router only once when discoveries overlap', async () => {
      vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      await manager.init();
      const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
      assert(listener);

      listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);
      listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

      await vi.waitFor(() => expect(dockerodeMock.listContainers).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalled());
      expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledOnce();
    });

    test('unregisters connections when their engine goes away and registers them again when it comes back', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      await manager.init();
      const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
      assert(listener);

      listener([]);

      await vi.waitFor(() => expect(connectionDisposable.dispose).toHaveBeenCalledOnce());
      expect(factoryDisposable.dispose).toHaveBeenCalledOnce();

      listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

      await vi.waitFor(() => expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledTimes(2));
    });

    describe('with a second engine', () => {
      const otherRouterInspectMock = vi.fn();
      const otherDockerodeMock = { listContainers: vi.fn(), getContainer: vi.fn() };
      const otherEndpoint = { path: '/run/podman/podman.sock', dockerode: otherDockerodeMock } as never;
      const firstEndpoint = { path: '/var/run/docker.sock', dockerode: dockerodeMock } as never;

      beforeEach(() => {
        otherDockerodeMock.listContainers.mockResolvedValue(existingContainers('running', 'other'));
        otherDockerodeMock.getContainer.mockReturnValue({ inspect: otherRouterInspectMock });
        otherRouterInspectMock.mockResolvedValue({
          HostConfig: { PortBindings: { '8899/tcp': [{ HostPort: '9999' }] } },
        });
      });

      test('discovers the routers of an engine added later', async () => {
        await manager.init();
        const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
        assert(listener);

        listener([firstEndpoint, otherEndpoint]);

        await vi.waitFor(() => expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledOnce());
        expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ id: 'other', endpoint: 'http://localhost:9999/v1' }),
        );
      });

      test('keeps the connections of the remaining engine when another engine goes away', async () => {
        const firstDisposable = { dispose: vi.fn() };
        const otherDisposable = { dispose: vi.fn() };
        vi.mocked(providerMock.registerInferenceProviderConnection)
          .mockReturnValueOnce(firstDisposable)
          .mockReturnValueOnce(otherDisposable);
        dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
        vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([firstEndpoint, otherEndpoint]);
        await manager.init();
        expect(providerMock.registerInferenceProviderConnection).toHaveBeenCalledTimes(2);
        const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
        assert(listener);

        listener([firstEndpoint]);

        await vi.waitFor(() => expect(otherDisposable.dispose).toHaveBeenCalledOnce());
        expect(firstDisposable.dispose).not.toHaveBeenCalled();
        expect(factoryDisposable.dispose).not.toHaveBeenCalled();
      });
    });

    // an unhandled rejection would fail the test run
    test('catches errors when registering the factory fails after endpoints change', async () => {
      vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);
      await manager.init();
      const listener = vi.mocked(containerExtensionAPIMock.onEndpointsChanged).mock.calls[0]?.[0];
      assert(listener);
      vi.mocked(providerMock.setSemanticRouterConnectionFactory).mockImplementation(() => {
        throw new Error('registration failed');
      });

      listener([{ path: '/var/run/docker.sock', dockerode: dockerodeMock } as never]);

      await vi.waitFor(() => expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledOnce());
      expect(dockerodeMock.listContainers).not.toHaveBeenCalled();
    });

    test('skips a router whose name is invalid', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running', '../../..'));
      vi.mocked(SemanticRouterConfigParser.prototype.validateName).mockImplementation(() => {
        throw new Error('invalid name');
      });

      await manager.init();

      expect(SemanticRouterConfigParser.prototype.validateName).toHaveBeenCalledWith('../../..');
      expect(stat).not.toHaveBeenCalled();
      expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('checks the config folder of the discovered router', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));

      await manager.init();

      expect(stat).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'existing'));
    });

    test.each([
      ['is missing', Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })],
      ['cannot be read', Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })],
    ])('skips a router whose config folder %s', async (_label, error) => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      vi.mocked(stat).mockRejectedValue(error);

      await manager.init();

      expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('skips a router whose config path is not a folder', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      vi.mocked(stat).mockResolvedValue({ isDirectory: () => false } as Stats);

      await manager.init();

      expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test.each([
      ['no port bindings', { HostConfig: {} }],
      ['another port bound', { HostConfig: { PortBindings: { '8080/tcp': [{ HostPort: '8888' }] } } }],
      ['an invalid listener host port', { HostConfig: { PortBindings: { '8899/tcp': [{ HostPort: '' }] } } }],
    ])('skips a router whose container has %s', async (_label, inspectResult) => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      routerInspectMock.mockResolvedValue(inspectResult);

      await manager.init();

      expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('keeps the factory registered when listing containers fails', async () => {
      dockerodeMock.listContainers.mockRejectedValue(new Error('engine unavailable'));

      await manager.init();

      expect(providerMock.setSemanticRouterConnectionFactory).toHaveBeenCalledOnce();
      expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('skips a router whose container cannot be inspected', async () => {
      dockerodeMock.listContainers.mockResolvedValue(existingContainers('running'));
      routerInspectMock.mockRejectedValue(new Error('inspect failed'));

      await expect(manager.init()).resolves.toBeUndefined();

      expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });
  });

  test('create creates the router container in standalone mode, stopped', async () => {
    await createConnection();

    expect(ImageHelper.prototype.ensureImage).toHaveBeenCalledOnce();
    expect(ImageHelper.prototype.ensureImage).toHaveBeenCalledWith(
      dockerodeMock,
      SemanticRouterImage.ROUTER,
      undefined,
    );
    expect(dockerodeMock.createContainer).toHaveBeenCalledOnce();
    expect(dockerodeMock.createContainer).toHaveBeenCalledWith({
      Image: SemanticRouterImage.ROUTER,
      // the image entrypoint starts the router on this config, serving the OpenAI-compatible API itself
      Cmd: ['/app/config.yaml'],
      Env: ['SR_LOG_ENCODING=console', 'VLLM_SR_GATEWAY=standalone'],
      Labels: { [SemanticRouterLabel.NAME]: 'my-router', [SemanticRouterLabel.ROLE]: 'router' },
      ExposedPorts: { '8899/tcp': {} },
      HostConfig: {
        PortBindings: { '8899/tcp': [{ HostIp: '127.0.0.1', HostPort: '50001' }] },
        // read-only, relabelled for SELinux
        Binds: [`${ROUTER_CONFIG_PATH}:/app/config.yaml:ro,Z`],
      },
    });
    expect(routerStartMock).not.toHaveBeenCalled();

    expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
      1,
      expect.toSatisfy(registeredConnection => {
        expect(registeredConnection.name).toBe('my-router');
        expect(registeredConnection.type).toBe('local');
        expect(registeredConnection.status()).toBe('stopped');
        expect(registeredConnection.endpoint).toBe('http://localhost:50001/v1');
        return true;
      }),
    );
  });

  test('create validates the name and the configuration and writes the generated router config', async () => {
    const config = stringify(defaultConfig);
    vi.mocked(createOpenAICompatible).mockReturnValueOnce({} as unknown as OpenAICompatibleProvider);

    await manager.create({ name: 'my-router', config });

    expect(SemanticRouterConfigParser.prototype.validateName).toHaveBeenCalledWith('my-router');
    expect(SemanticRouterConfigParser.prototype.parseConfig).toHaveBeenCalledWith(config);
    expect(RouterConfigGenerator.prototype.generate).toHaveBeenCalledWith(PARSED_CONFIG);
    expect(writeFile).toHaveBeenCalledOnce();
    expect(writeFile).toHaveBeenCalledWith(ROUTER_CONFIG_PATH, GENERATED_ROUTER_CONFIG, 'utf-8');
  });

  describe('listener', () => {
    function withListener(listener: { address: string; port: number }): void {
      vi.mocked(SemanticRouterConfigParser.prototype.parseConfig).mockReturnValue({
        ...PARSED_CONFIG,
        listeners: [listener],
      });
    }

    test('publishes the router listener on the requested address and port', async () => {
      withListener({ address: '192.168.1.10', port: 8899 });

      await createConnection();

      expect(net.getFreePort).toHaveBeenCalledOnce();
      expect(net.getFreePort).toHaveBeenCalledWith(8899);
      expect(dockerodeMock.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          HostConfig: expect.objectContaining({
            PortBindings: { '8899/tcp': [{ HostIp: '192.168.1.10', HostPort: '8899' }] },
          }),
        }),
      );
      expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ endpoint: 'http://192.168.1.10:8899/v1' }),
      );
    });

    test('picks a free port when the listener port is 0', async () => {
      await createConnection();

      expect(net.getFreePort).toHaveBeenCalledWith(0);
      expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ endpoint: 'http://localhost:50001/v1' }),
      );
    });

    test.each([
      ['0.0.0.0', 'http://localhost:8899/v1'],
      ['127.0.0.1', 'http://localhost:8899/v1'],
      ['::', 'http://localhost:8899/v1'],
      ['fd00::10', 'http://[fd00::10]:8899/v1'],
    ])('registers the endpoint reachable for listener address %s', async (address, endpoint) => {
      withListener({ address, port: 8899 });

      await createConnection();

      expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ endpoint }),
      );
    });

    test('rejects a requested port that is already in use without side effects', async () => {
      withListener({ address: '127.0.0.1', port: 8899 });
      vi.mocked(net.getFreePort).mockResolvedValue(8900);

      await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
        'Port 8899 is already in use',
      );

      expect(mkdir).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
      expect(dockerodeMock.createContainer).not.toHaveBeenCalled();
    });
  });

  test('create fails without creating the container when no free port is available', async () => {
    vi.mocked(net.getFreePort).mockRejectedValue(new Error('Unable to find a free port'));

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'Unable to find a free port',
    );
    expect(dockerodeMock.createContainer).not.toHaveBeenCalled();
  });

  // nothing must be looked up, written, pulled or created before the input is validated
  function expectNoSideEffects(): void {
    expect(containerExtensionAPIMock.getEndpoints).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(ImageHelper.prototype.ensureImage).not.toHaveBeenCalled();
    expect(dockerodeMock.createContainer).not.toHaveBeenCalled();
  }

  test('create rejects an invalid name without side effects', async () => {
    vi.mocked(SemanticRouterConfigParser.prototype.validateName).mockImplementation(() => {
      throw new Error('invalid name');
    });

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'invalid name',
    );

    expectNoSideEffects();
  });

  test('create rejects an invalid configuration without side effects', async () => {
    vi.mocked(SemanticRouterConfigParser.prototype.parseConfig).mockImplementation(() => {
      throw new Error('invalid configuration');
    });

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'invalid configuration',
    );

    expectNoSideEffects();
  });

  test('create throws when no container engine is available', async () => {
    vi.mocked(containerExtensionAPIMock.getEndpoints).mockReturnValue([]);

    await expect(manager.create({ name: 'no-engine', config: stringify(defaultConfig) })).rejects.toThrow(
      'No container engine available',
    );
  });

  test('create uses the name as connection id and creates its config folder', async () => {
    vi.mocked(createOpenAICompatible).mockReturnValueOnce({} as unknown as OpenAICompatibleProvider);

    const result = await manager.create({ name: 'my-router', config: stringify(defaultConfig) });

    expect(result).toEqual({ connectionId: 'my-router' });
    expect(mkdir).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs'), { recursive: true });
    expect(mkdir).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'my-router'));
    expect(providerMock.registerInferenceProviderConnection).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: 'my-router' }),
    );
  });

  test('create rejects when the config folder already exists', async () => {
    vi.mocked(mkdir)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' }));

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      `A semantic router named 'my-router' already exists`,
    );
    expect(writeFile).not.toHaveBeenCalled();
    expect(dockerodeMock.createContainer).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });

  test('create propagates other errors when creating the config folder', async () => {
    vi.mocked(mkdir)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'EACCES: permission denied',
    );
    expect(dockerodeMock.createContainer).not.toHaveBeenCalled();
    expect(rm).not.toHaveBeenCalled();
  });

  describe('logger', () => {
    const loggerMock = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };

    beforeEach(() => {
      vi.mocked(createOpenAICompatible).mockReturnValue({} as unknown as OpenAICompatibleProvider);
    });

    test('create ensures the router image with the logger', async () => {
      await manager.create({ name: 'my-router', config: stringify(defaultConfig) }, loggerMock);

      expect(ImageHelper.prototype.ensureImage).toHaveBeenCalledWith(
        dockerodeMock,
        SemanticRouterImage.ROUTER,
        loggerMock,
      );
    });

    test('create reports failures to the logger', async () => {
      vi.mocked(ImageHelper.prototype.ensureImage).mockRejectedValue(new Error('offline'));

      await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) }, loggerMock)).rejects.toThrow(
        'offline',
      );

      expect(loggerMock.error).toHaveBeenCalledWith(
        `Failed to create semantic router 'my-router':`,
        expect.objectContaining({ message: 'offline' }),
      );
    });

    test('factory create forwards the logger', async () => {
      await manager.init();
      const factory = vi.mocked(providerMock.setSemanticRouterConnectionFactory).mock.calls[0]?.[0];
      assert(factory);

      await factory.create({ name: 'my-router', config: stringify(defaultConfig) }, loggerMock);

      expect(ImageHelper.prototype.ensureImage).toHaveBeenCalledWith(
        dockerodeMock,
        SemanticRouterImage.ROUTER,
        loggerMock,
      );
    });
  });

  test('create removes the config folder when pulling the image fails', async () => {
    vi.mocked(ImageHelper.prototype.ensureImage).mockRejectedValue(new Error('pull failed'));

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'pull failed',
    );
    expect(rm).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'my-router'), {
      recursive: true,
      force: true,
    });
    expect(providerMock.registerInferenceProviderConnection).not.toHaveBeenCalled();
    expect(routerRemoveMock).not.toHaveBeenCalled();
  });

  test('create removes the container and the config folder when registering the connection fails', async () => {
    vi.mocked(providerMock.registerInferenceProviderConnection).mockImplementation(() => {
      throw new Error('registration failed');
    });

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'registration failed',
    );
    expect(routerRemoveMock).toHaveBeenCalledWith({ force: true });
    expect(rm).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'my-router'), {
      recursive: true,
      force: true,
    });
  });

  test('create still removes the config folder and rethrows when the container cannot be removed', async () => {
    vi.mocked(providerMock.registerInferenceProviderConnection).mockImplementation(() => {
      throw new Error('registration failed');
    });
    routerRemoveMock.mockRejectedValue(new Error('remove failed'));

    await expect(manager.create({ name: 'my-router', config: stringify(defaultConfig) })).rejects.toThrow(
      'registration failed',
    );
    expect(rm).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'my-router'), {
      recursive: true,
      force: true,
    });
  });

  describe('lifecycle.start', () => {
    test('starts the container, then waits for the listener /ready before reporting started', async () => {
      const { promise: ready, resolve: becomeReady } = Promise.withResolvers<void>();
      vi.mocked(NetworkHelper.prototype.waitForHttpOk).mockReturnValue(ready);
      const connection = await createConnection();
      assert(connection.lifecycle?.start);

      const starting = connection.lifecycle.start({} as never);

      await vi.waitFor(() => expect(NetworkHelper.prototype.waitForHttpOk).toHaveBeenCalled());
      expect(NetworkHelper.prototype.waitForHttpOk).toHaveBeenCalledWith('http://localhost:50001/ready', {
        timeout: 120_000,
        interval: 10_000,
      });
      const [waitOrder] = vi.mocked(NetworkHelper.prototype.waitForHttpOk).mock.invocationCallOrder;
      const [startOrder] = routerStartMock.mock.invocationCallOrder;
      assert(waitOrder !== undefined && startOrder !== undefined);
      expect(startOrder).toBeLessThan(waitOrder);
      expect(connection.status()).toBe('starting');

      becomeReady();
      await starting;

      expect(connection.status()).toBe('started');
    });

    test('stops the container and stays stopped when the router does not become ready', async () => {
      vi.mocked(NetworkHelper.prototype.waitForHttpOk).mockRejectedValue(new Error('Timed out'));
      const connection = await createConnection();
      assert(connection.lifecycle?.start);

      await expect(connection.lifecycle.start({} as never)).rejects.toThrow('Timed out');

      expect(routerStopMock).toHaveBeenCalled();
      expect(connection.status()).toBe('stopped');
    });

    test('rethrows the readiness error when stopping the container fails', async () => {
      vi.mocked(NetworkHelper.prototype.waitForHttpOk).mockRejectedValue(new Error('Timed out'));
      routerStopMock.mockRejectedValue(new Error('stop failed'));
      const connection = await createConnection();
      assert(connection.lifecycle?.start);

      await expect(connection.lifecycle.start({} as never)).rejects.toThrow('Timed out');

      expect(connection.status()).toBe('stopped');
    });

    test('does not wait for the router when the container fails to start', async () => {
      routerStartMock.mockRejectedValue(new Error('start failed'));
      const connection = await createConnection();
      assert(connection.lifecycle?.start);

      await expect(connection.lifecycle.start({} as never)).rejects.toThrow('start failed');

      expect(NetworkHelper.prototype.waitForHttpOk).not.toHaveBeenCalled();
      expect(connection.status()).toBe('stopped');
    });

    test('treats an already started container as started', async () => {
      routerStartMock.mockRejectedValue(Object.assign(new Error('container already started'), { statusCode: 304 }));
      const connection = await createConnection();
      assert(connection.lifecycle?.start);

      await expect(connection.lifecycle.start({} as never)).resolves.toBeUndefined();

      expect(connection.status()).toBe('started');
    });

    test('keeps reporting starting when containers change while waiting', async () => {
      const { promise: ready, resolve: becomeReady } = Promise.withResolvers<void>();
      vi.mocked(NetworkHelper.prototype.waitForHttpOk).mockReturnValue(ready);
      await manager.init();
      const connection = await createConnection();
      assert(connection.lifecycle?.start);
      const onContainersChanged = vi.mocked(containerExtensionAPIMock.onContainersChanged).mock.calls[0]?.[0];
      assert(onContainersChanged);
      const starting = connection.lifecycle.start({} as never);
      await vi.waitFor(() => expect(NetworkHelper.prototype.waitForHttpOk).toHaveBeenCalled());
      dockerodeMock.listContainers.mockResolvedValue([{ Id: 'router-container-id', State: 'running', Labels: {} }]);

      await onContainersChanged();

      expect(connection.status()).toBe('starting');
      becomeReady();
      await starting;
      expect(connection.status()).toBe('started');
    });
  });

  describe('lifecycle.stop', () => {
    async function createStartedConnection(): Promise<RegisteredConnection> {
      const connection = await createConnection();
      assert(connection.lifecycle?.start);
      await connection.lifecycle.start({} as never);
      expect(connection.status()).toBe('started');
      return connection;
    }

    test('stops the container and updates the status', async () => {
      const connection = await createStartedConnection();
      assert(connection.lifecycle?.stop);

      await connection.lifecycle.stop({} as never);

      expect(routerStopMock).toHaveBeenCalled();
      expect(connection.status()).toBe('stopped');
    });

    test('marks the connection stopped and reports the error when the container fails to stop', async () => {
      const connection = await createStartedConnection();
      routerStopMock.mockRejectedValue(Object.assign(new Error('stop failed'), { statusCode: 500 }));
      assert(connection.lifecycle?.stop);

      const error = await connection.lifecycle.stop({} as never).catch((err: unknown) => err);

      expect(connection.status()).toBe('stopped');
      assert(error instanceof Error);
      expect(error.message).toBe(`Failed to stop semantic router 'my-router'`);
      expect(error.cause).toEqual(expect.objectContaining({ message: 'stop failed' }));
    });

    test('treats an already stopped container as stopped', async () => {
      const connection = await createStartedConnection();
      routerStopMock.mockRejectedValue(Object.assign(new Error('container already stopped'), { statusCode: 304 }));
      assert(connection.lifecycle?.stop);

      await expect(connection.lifecycle.stop({} as never)).resolves.toBeUndefined();

      expect(connection.status()).toBe('stopped');
    });
  });

  describe('container changes', () => {
    const containerInfo = (state: string): unknown => ({ Id: 'router-container-id', State: state, Labels: {} });

    async function createWatchedConnection(): Promise<{
      connection: RegisteredConnection;
      onContainersChanged: () => unknown;
    }> {
      await manager.init();
      const connection = await createConnection();
      const onContainersChanged = vi.mocked(containerExtensionAPIMock.onContainersChanged).mock.calls[0]?.[0];
      assert(onContainersChanged);
      // the listener returns the refresh promise
      return { connection, onContainersChanged: (): unknown => onContainersChanged() };
    }

    test.each([
      { state: 'running', status: 'started' },
      { state: 'exited', status: 'stopped' },
    ])('reports $status when the container is $state', async ({ state, status }) => {
      const { connection, onContainersChanged } = await createWatchedConnection();
      dockerodeMock.listContainers.mockResolvedValue([containerInfo(state)]);

      onContainersChanged();

      await vi.waitFor(() => expect(connection.status()).toBe(status));
      expect(connectionDisposable.dispose).not.toHaveBeenCalled();
    });

    test('marks a started connection stopped when the container is stopped outside of the extension', async () => {
      const { connection, onContainersChanged } = await createWatchedConnection();
      assert(connection.lifecycle?.start);
      await connection.lifecycle.start({} as never);
      expect(connection.status()).toBe('started');
      dockerodeMock.listContainers.mockResolvedValue([containerInfo('exited')]);

      onContainersChanged();

      await vi.waitFor(() => expect(connection.status()).toBe('stopped'));
    });

    test('unregisters the connection when the container is removed', async () => {
      const { onContainersChanged } = await createWatchedConnection();
      dockerodeMock.listContainers.mockResolvedValue([]);

      onContainersChanged();

      await vi.waitFor(() => expect(connectionDisposable.dispose).toHaveBeenCalledOnce());
      // no longer tracked: dispose() does not dispose it again
      manager.dispose();
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('keeps the connection when listing containers fails', async () => {
      const { connection, onContainersChanged } = await createWatchedConnection();
      dockerodeMock.listContainers.mockRejectedValue(new Error('engine unavailable'));

      onContainersChanged();

      await vi.waitFor(() => expect(dockerodeMock.listContainers).toHaveBeenCalledTimes(2));
      expect(connectionDisposable.dispose).not.toHaveBeenCalled();
      expect(connection.status()).toBe('stopped');
    });

    test('does not drop a connection registered while a refresh is listing containers', async () => {
      const { promise: listing, resolve: finishListing } = Promise.withResolvers<unknown[]>();
      const { connection, onContainersChanged } = await createWatchedConnection();
      dockerodeMock.listContainers.mockReturnValueOnce(listing);

      const refreshing = onContainersChanged();
      // the router is deleted and recreated with the same name while the refresh waits for the engine
      assert(connection.lifecycle?.delete);
      await connection.lifecycle.delete();
      vi.mocked(createOpenAICompatible).mockReturnValueOnce({} as unknown as OpenAICompatibleProvider);
      const recreatedDisposable = { dispose: vi.fn() };
      vi.mocked(providerMock.registerInferenceProviderConnection).mockReturnValueOnce(recreatedDisposable);
      await manager.create({ name: 'my-router', config: stringify(defaultConfig) });
      finishListing([]);
      await refreshing;

      expect(recreatedDisposable.dispose).not.toHaveBeenCalled();
      // still tracked: dispose() disposes it
      manager.dispose();
      expect(recreatedDisposable.dispose).toHaveBeenCalledOnce();
    });
  });

  describe('lifecycle.delete', () => {
    const httpError = (statusCode: number): Error => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });

    test('stops and removes the container, removes the config folder and unregisters the connection', async () => {
      const connection = await createConnection('delete-me');
      assert(connection.lifecycle?.delete);

      await connection.lifecycle.delete();

      expect(routerStopMock).toHaveBeenCalled();
      expect(routerRemoveMock).toHaveBeenCalled();
      expect(rm).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'delete-me'), {
        recursive: true,
        force: true,
      });
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('unregisters the connection even when the config folder cannot be removed', async () => {
      const connection = await createConnection('delete-me');
      assert(connection.lifecycle?.delete);
      vi.mocked(rm).mockRejectedValue(new Error('EBUSY: resource busy'));

      await expect(connection.lifecycle.delete()).rejects.toThrow('EBUSY: resource busy');

      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
      // the connection is no longer tracked, so dispose() does not dispose it again
      manager.dispose();
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('keeps the folder and the connection and reports the error when the container cannot be removed', async () => {
      const connection = await createConnection('delete-me');
      routerRemoveMock.mockRejectedValue(httpError(500));
      assert(connection.lifecycle?.delete);

      const error = await connection.lifecycle.delete().catch((err: unknown) => err);

      assert(error instanceof Error);
      expect(error.message).toBe(`Failed to delete semantic router 'delete-me'`);
      expect(error.cause).toEqual(expect.objectContaining({ statusCode: 500 }));
      expect(rm).not.toHaveBeenCalled();
      expect(connectionDisposable.dispose).not.toHaveBeenCalled();
      // still tracked: dispose() disposes it
      manager.dispose();
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('can be retried after a failed removal', async () => {
      const connection = await createConnection('delete-me');
      routerRemoveMock.mockRejectedValueOnce(httpError(500));
      assert(connection.lifecycle?.delete);
      await expect(connection.lifecycle.delete()).rejects.toThrow(`Failed to delete semantic router 'delete-me'`);

      await expect(connection.lifecycle.delete()).resolves.toBeUndefined();

      expect(rm).toHaveBeenCalledWith(path.join(STORAGE_PATH, 'configs', 'delete-me'), {
        recursive: true,
        force: true,
      });
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('treats a container that is already removed as removed', async () => {
      const connection = await createConnection('delete-me');
      routerStopMock.mockRejectedValue(httpError(404));
      routerRemoveMock.mockRejectedValue(httpError(404));
      assert(connection.lifecycle?.delete);

      await expect(connection.lifecycle.delete()).resolves.toBeUndefined();

      expect(rm).toHaveBeenCalled();
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test.each([304, 500])('still removes a container whose stop fails with %s', async statusCode => {
      const connection = await createConnection('delete-me');
      routerStopMock.mockRejectedValue(httpError(statusCode));
      assert(connection.lifecycle?.delete);

      await expect(connection.lifecycle.delete()).resolves.toBeUndefined();

      expect(routerRemoveMock).toHaveBeenCalled();
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });
  });

  test('dispose cleans up factory and all connection registrations', async () => {
    await manager.init();
    await createConnection('dispose-router');

    manager.dispose();

    expect(factoryDisposable.dispose).toHaveBeenCalled();
    expect(connectionDisposable.dispose).toHaveBeenCalled();
    expect(endpointsSubscription.dispose).toHaveBeenCalled();
    expect(containersSubscription.dispose).toHaveBeenCalled();
  });
});
