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

import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { isIPv6 } from 'node:net';
import { join } from 'node:path';

import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type {
  Disposable,
  ExtensionContext,
  Logger,
  Provider,
  SemanticRouter,
  SemanticRouterCreateParams,
} from '@openkaiden/api';
import { net } from '@openkaiden/api';
import type { ContainerExtensionAPI, EndpointConnection } from '@openkaiden/container-extension-api';
import type Dockerode from 'dockerode';
import { inject, injectable } from 'inversify';

import {
  SemanticRouterImage,
  SemanticRouterLabel,
  SemanticRouterPort,
  SemanticRouterRole,
} from '/@/api/semantic-router-container-info';
import { ContainerFinder } from '/@/helper/container-finder';
import { ImageHelper } from '/@/helper/image-helper';
import { NetworkHelper } from '/@/helper/network-helper';
import { RouterConfigGenerator } from '/@/helper/router-config-generator';
import { SemanticRouterConfigParser } from '/@/helper/semantic-router-config-parser';
import { ContainerExtensionAPISymbol, ExtensionContextSymbol, VllmSemanticRouterProvider } from '/@/inject/symbol';

interface ManagedConnection {
  routerContainerId: string;
  dockerode: Dockerode;
  // socket path of the engine the container runs on
  endpointPath: string;
  disposable: Disposable;
  // host and port the router listener is reached on from this machine
  host: string;
  port: number;
  running: boolean;
  // set while waiting for the router to be ready after starting the container
  starting: boolean;
}

@injectable()
export class SemanticRouterContainerManager {
  private static readonly READY_TIMEOUT_MS = 120_000;
  private static readonly READY_POLL_INTERVAL_MS = 10_000;
  private static readonly CONFIGS_FOLDER = 'configs';
  private static readonly ROUTER_CONFIG_FILE = 'config.yaml';
  private static readonly ROUTER_CONFIG_CONTAINER_PATH = '/app/config.yaml';

  @inject(VllmSemanticRouterProvider)
  private provider: Provider;

  @inject(ContainerExtensionAPISymbol)
  private containerExtensionAPI: ContainerExtensionAPI;

  @inject(ExtensionContextSymbol)
  private extensionContext: ExtensionContext;

  @inject(ContainerFinder)
  private containerFinder: ContainerFinder;

  @inject(NetworkHelper)
  private networkHelper: NetworkHelper;

  @inject(SemanticRouterConfigParser)
  private configParser: SemanticRouterConfigParser;

  @inject(RouterConfigGenerator)
  private routerConfigGenerator: RouterConfigGenerator;

  @inject(ImageHelper)
  private imageHelper: ImageHelper;

  #connections: Map<string, ManagedConnection> = new Map();
  #factoryDisposable: Disposable | undefined;
  #endpointsSubscription: Disposable | undefined;
  #containersSubscription: Disposable | undefined;

  async init(): Promise<void> {
    // containers can be stopped, started or removed outside of this extension (or crash)
    this.#containersSubscription = this.containerExtensionAPI.onContainersChanged(() =>
      this.refreshConnections().catch((err: unknown) =>
        console.error('vllm-semantic-router: failed to refresh semantic router connections', err),
      ),
    );
    this.#endpointsSubscription = this.containerExtensionAPI.onEndpointsChanged(endpoints =>
      this.updateFactoryRegistration(endpoints).catch((err: unknown) =>
        console.error('vllm-semantic-router: failed to update semantic router factory registration', err),
      ),
    );
    await this.updateFactoryRegistration(this.containerExtensionAPI.getEndpoints());
  }

  private async updateFactoryRegistration(endpoints: readonly EndpointConnection[]): Promise<void> {
    this.unregisterConnectionsOfRemovedEndpoints(endpoints);
    if (endpoints.length > 0) {
      if (!this.#factoryDisposable) {
        this.#factoryDisposable = this.provider.setSemanticRouterConnectionFactory({
          type: 'vllm',
          create: async (params: SemanticRouterCreateParams, logger?: Logger): Promise<SemanticRouter> => {
            return this.create(params, logger);
          },
        });
      }
      // engines may have been added: discovery skips the routers already registered
      await this.discoverExistingConnections(endpoints);
    } else if (this.#factoryDisposable) {
      this.#factoryDisposable.dispose();
      this.#factoryDisposable = undefined;
    }
  }

  // update the running state of the known connections and drop the ones whose container is gone
  private async refreshConnections(): Promise<void> {
    // only connections known before listing: a router registered meanwhile must not be dropped
    const byEndpoint = new Map<string, [string, ManagedConnection][]>();
    for (const entry of this.#connections) {
      const entries = byEndpoint.get(entry[1].endpointPath) ?? [];
      entries.push(entry);
      byEndpoint.set(entry[1].endpointPath, entries);
    }

    for (const [endpointPath, entries] of byEndpoint) {
      let containers: Dockerode.ContainerInfo[];
      try {
        containers = await entries[0][1].dockerode.listContainers({ all: true });
      } catch (err: unknown) {
        console.error(`vllm-semantic-router: failed to list containers of ${endpointPath}`, err);
        continue;
      }
      for (const [connectionId, managed] of entries) {
        const router = containers.find(c => c.Id === managed.routerContainerId);
        if (!router) {
          if (this.#connections.get(connectionId) === managed) {
            console.warn(`vllm-semantic-router: container of semantic router '${connectionId}' is gone`);
            managed.disposable.dispose();
            this.#connections.delete(connectionId);
          }
          continue;
        }
        // while starting, status() reports starting until the router is ready
        managed.running = router.State === 'running';
      }
    }
  }

  private unregisterConnectionsOfRemovedEndpoints(endpoints: readonly EndpointConnection[]): void {
    const paths = new Set(endpoints.map(endpoint => endpoint.path));
    for (const [connectionId, managed] of this.#connections) {
      if (!paths.has(managed.endpointPath)) {
        managed.disposable.dispose();
        this.#connections.delete(connectionId);
      }
    }
  }

  private async discoverExistingConnections(endpoints: readonly EndpointConnection[]): Promise<void> {
    for (const { path: endpointPath, dockerode } of endpoints) {
      let containers: Dockerode.ContainerInfo[];
      try {
        containers = await dockerode.listContainers({ all: true });
      } catch (err: unknown) {
        console.error('vllm-semantic-router: failed to list containers', err);
        continue;
      }

      const srContainers = this.containerFinder.findSemanticRouterContainers(containers);
      for (const router of srContainers.filter(c => c.Labels[SemanticRouterLabel.ROLE] === SemanticRouterRole.ROUTER)) {
        // labels come from any container on the engine: validate before using the name as a path
        const name = router.Labels[SemanticRouterLabel.NAME];
        try {
          this.configParser.validateName(name);
        } catch (err: unknown) {
          console.warn(`vllm-semantic-router: skipping container ${router.Id} with invalid name`, err);
          continue;
        }
        if (this.#connections.has(name)) {
          continue;
        }
        if (!(await this.isConfigFolderPresent(name))) {
          console.warn(`vllm-semantic-router: no config folder found for semantic router '${name}', skipping`);
          continue;
        }
        try {
          // port bindings are only listed for running containers, so inspect to also support stopped ones
          const routerInfo = await dockerode.getContainer(router.Id).inspect();
          const binding = routerInfo.HostConfig.PortBindings?.[`${SemanticRouterPort.ROUTER_LISTEN}/tcp`]?.[0];
          const hostPort = Number(binding?.HostPort);
          if (!Number.isInteger(hostPort) || hostPort <= 0) {
            console.warn(`vllm-semantic-router: listener port not bound for semantic router '${name}', skipping`);
            continue;
          }
          await this.registerInferenceConnection(
            name,
            name,
            this.getEndpointHost(binding?.HostIp ?? ''),
            hostPort,
            dockerode,
            endpointPath,
            router.Id,
            router.State === 'running',
          );
        } catch (err: unknown) {
          console.error(`vllm-semantic-router: failed to register existing semantic router '${name}'`, err);
        }
      }
    }
  }

  private getConfigsDir(): string {
    return join(this.extensionContext.storagePath, SemanticRouterContainerManager.CONFIGS_FOLDER);
  }

  private getRouterDir(name: string): string {
    return join(this.getConfigsDir(), name);
  }

  private async isConfigFolderPresent(name: string): Promise<boolean> {
    const routerDir = this.getRouterDir(name);
    try {
      return (await stat(routerDir)).isDirectory();
    } catch (err: unknown) {
      if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
        console.error(`vllm-semantic-router: failed to check config folder ${routerDir}`, err);
      }
      return false;
    }
  }

  // the port requested by the listener must be free; 0 or less picks a free port
  private async resolveHostPort(requestedPort: number): Promise<number> {
    if (requestedPort <= 0) {
      return net.getFreePort(0);
    }
    if ((await net.getFreePort(requestedPort)) !== requestedPort) {
      throw new Error(`Port ${requestedPort} is already in use`);
    }
    return requestedPort;
  }

  // host to reach a port published on `address` from this machine
  private getEndpointHost(address: string): string {
    if (address === '' || address === '0.0.0.0' || address === '::' || address === '127.0.0.1') {
      return 'localhost';
    }
    return isIPv6(address) ? `[${address}]` : address;
  }

  async create(params: SemanticRouterCreateParams, logger?: Logger): Promise<SemanticRouter> {
    this.configParser.validateName(params.name);
    const routerConfig = this.configParser.parseConfig(params.config);

    const endpoints = this.containerExtensionAPI.getEndpoints();
    if (endpoints.length === 0) {
      throw new Error('No container engine available');
    }
    const { path: endpointPath, dockerode } = endpoints[0];
    // parseConfig already ensured exactly one listener
    const [listener] = routerConfig.listeners;
    const hostPort = await this.resolveHostPort(listener.port);

    await mkdir(this.getConfigsDir(), { recursive: true });
    const routerDir = this.getRouterDir(params.name);
    try {
      await mkdir(routerDir);
    } catch (err: unknown) {
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') {
        throw new Error(`A semantic router named '${params.name}' already exists`);
      }
      throw err;
    }

    const created: { container?: Dockerode.Container } = {};
    try {
      return await this.createRouterContainer(
        params,
        this.routerConfigGenerator.generate(routerConfig),
        listener.address,
        hostPort,
        dockerode,
        endpointPath,
        routerDir,
        created,
        logger,
      );
    } catch (err: unknown) {
      console.error(`vllm-semantic-router: failed to create semantic router '${params.name}'`, err);
      logger?.error(`Failed to create semantic router '${params.name}':`, err);
      try {
        await created.container?.remove({ force: true });
      } catch (removeErr: unknown) {
        console.error(`vllm-semantic-router: failed to remove container ${created.container?.id}`, removeErr);
      }
      await rm(routerDir, { recursive: true, force: true });
      throw err;
    }
  }

  private async createRouterContainer(
    params: SemanticRouterCreateParams,
    routerConfig: string,
    hostAddress: string,
    hostPort: number,
    dockerode: Dockerode,
    endpointPath: string,
    routerDir: string,
    created: { container?: Dockerode.Container },
    logger?: Logger,
  ): Promise<SemanticRouter> {
    const connectionId = params.name;

    const configFilePath = join(routerDir, SemanticRouterContainerManager.ROUTER_CONFIG_FILE);
    await writeFile(configFilePath, routerConfig, 'utf-8');

    await this.imageHelper.ensureImage(dockerode, SemanticRouterImage.ROUTER, logger);

    created.container = await dockerode.createContainer({
      Image: SemanticRouterImage.ROUTER,
      // with a config path, the image entrypoint starts the router on it; standalone, the router serves the
      // OpenAI-compatible API on its listener and proxies to the backends itself
      Cmd: [SemanticRouterContainerManager.ROUTER_CONFIG_CONTAINER_PATH],
      Env: ['SR_LOG_ENCODING=console', 'VLLM_SR_GATEWAY=standalone'],
      Labels: {
        [SemanticRouterLabel.NAME]: params.name,
        [SemanticRouterLabel.ROLE]: SemanticRouterRole.ROUTER,
      },
      ExposedPorts: {
        [`${SemanticRouterPort.ROUTER_LISTEN}/tcp`]: {},
      },
      HostConfig: {
        PortBindings: {
          [`${SemanticRouterPort.ROUTER_LISTEN}/tcp`]: [{ HostIp: hostAddress, HostPort: String(hostPort) }],
        },
        // read-only, relabelled with :Z so that SELinux enforcing hosts let the container read it (no effect elsewhere)
        Binds: [`${configFilePath}:${SemanticRouterContainerManager.ROUTER_CONFIG_CONTAINER_PATH}:ro,Z`],
      },
    });

    await this.registerInferenceConnection(
      params.name,
      connectionId,
      this.getEndpointHost(hostAddress),
      hostPort,
      dockerode,
      endpointPath,
      created.container.id,
      false,
    );

    return { connectionId };
  }

  private async registerInferenceConnection(
    name: string,
    connectionId: string,
    host: string,
    port: number,
    dockerode: Dockerode,
    endpointPath: string,
    routerContainerId: string,
    running: boolean,
  ): Promise<void> {
    // discovery runs on every endpoints change and may overlap with another discovery or a creation
    if (this.#connections.has(connectionId)) {
      return;
    }
    const sdk = createOpenAICompatible({
      baseURL: `http://${host}:${port}/v1`,
      name: `vllm-sr/${name}`,
    });

    const managed: Omit<ManagedConnection, 'disposable'> = {
      routerContainerId,
      dockerode,
      endpointPath,
      host,
      port,
      running,
      starting: false,
    };

    const disposable = this.provider.registerInferenceProviderConnection({
      id: connectionId,
      name: name,
      type: 'local',
      llmMetadata: { name: 'openai', semanticRouter: name },
      endpoint: `http://${host}:${port}/v1`,
      sdk,
      status() {
        if (managed.starting) {
          return 'starting';
        }
        return managed.running ? 'started' : 'stopped';
      },
      models: [
        {
          label: `Semantic Router ${name}`,
        },
      ],
      credentials() {
        return {};
      },
      lifecycle: {
        start: async (): Promise<void> => {
          await this.startRouter(name, managed);
        },
        stop: async (): Promise<void> => {
          await this.stopRouter(name, managed);
        },
        delete: async (): Promise<void> => {
          await this.deleteConnection(connectionId, dockerode, routerContainerId, name);
        },
      },
    });

    // keep the same object: status() and the lifecycle read and update it
    this.#connections.set(connectionId, Object.assign(managed, { disposable }));
  }

  // 304 Not Modified: the container is already in the requested state
  private isNotModified(err: unknown): boolean {
    return err instanceof Error && 'statusCode' in err && err.statusCode === 304;
  }

  // 404 Not Found: the container does not exist anymore
  private isNotFound(err: unknown): boolean {
    return err instanceof Error && 'statusCode' in err && err.statusCode === 404;
  }

  // the connection becomes started once the router answers on /ready; if it does not, the container is stopped again
  // so that the connection is not left half started
  private async startRouter(
    name: string,
    managed: Pick<ManagedConnection, 'dockerode' | 'routerContainerId' | 'host' | 'port' | 'running' | 'starting'>,
  ): Promise<void> {
    managed.starting = true;
    try {
      try {
        await managed.dockerode.getContainer(managed.routerContainerId).start();
      } catch (err: unknown) {
        if (!this.isNotModified(err)) {
          console.error(`vllm-semantic-router: failed to start the container of router ${name}`, err);
          throw err;
        }
        // already started
      }

      try {
        await this.networkHelper.waitForHttpOk(`http://${managed.host}:${managed.port}/ready`, {
          timeout: SemanticRouterContainerManager.READY_TIMEOUT_MS,
          interval: SemanticRouterContainerManager.READY_POLL_INTERVAL_MS,
        });
      } catch (err: unknown) {
        console.error(`vllm-semantic-router: router ${name} did not become ready`, err);
        try {
          await this.stopRouter(name, managed);
        } catch (rollbackErr: unknown) {
          console.error(`vllm-semantic-router: failed to roll back start of router ${name}`, rollbackErr);
        }
        throw err;
      }
      managed.running = true;
    } finally {
      managed.starting = false;
    }
  }

  // the connection is marked as stopped even if stopping the container fails
  private async stopRouter(
    name: string,
    managed: Pick<ManagedConnection, 'dockerode' | 'routerContainerId' | 'running'>,
  ): Promise<void> {
    try {
      await managed.dockerode.getContainer(managed.routerContainerId).stop();
    } catch (err: unknown) {
      if (!this.isNotModified(err)) {
        console.error(`vllm-semantic-router: failed to stop the container of router ${name}`, err);
        throw new Error(`Failed to stop semantic router '${name}'`, { cause: err });
      }
      // already stopped
    } finally {
      managed.running = false;
    }
  }

  private async deleteConnection(
    connectionId: string,
    dockerode: Dockerode,
    routerContainerId: string,
    name: string,
  ): Promise<void> {
    const container = dockerode.getContainer(routerContainerId);
    try {
      await container.stop();
    } catch (err: unknown) {
      // already stopped is expected; removal decides whether the delete succeeds
      if (!this.isNotModified(err)) {
        console.error(`vllm-semantic-router: failed to stop the container of router ${name}`, err);
      }
    }
    try {
      await container.remove();
    } catch (err: unknown) {
      if (!this.isNotFound(err)) {
        console.error(`vllm-semantic-router: failed to remove the container of router ${name}`, err);
        // the router still exists: keep its folder and connection so that it stays discoverable and can be deleted again
        throw new Error(`Failed to delete semantic router '${name}'`, { cause: err });
      }
      // already removed
    }

    const routerDir = this.getRouterDir(name);
    try {
      await rm(routerDir, { recursive: true, force: true });
    } finally {
      // the container is gone: always unregister the connection
      const managed = this.#connections.get(connectionId);
      managed?.disposable.dispose();
      this.#connections.delete(connectionId);
    }
  }

  dispose(): void {
    this.#containersSubscription?.dispose();
    this.#containersSubscription = undefined;
    this.#endpointsSubscription?.dispose();
    this.#endpointsSubscription = undefined;
    this.#factoryDisposable?.dispose();
    this.#factoryDisposable = undefined;
    for (const managed of this.#connections.values()) {
      managed.disposable.dispose();
    }
    this.#connections.clear();
  }
}
