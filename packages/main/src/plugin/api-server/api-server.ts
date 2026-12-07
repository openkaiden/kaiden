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

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { join } from 'node:path';

import {
  type components,
  createValidator,
  type operations,
  spec as openApiSpec,
  type ValidateFunction,
} from '@openkaiden/api-server-openapi-spec';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { inject, injectable, postConstruct, preDestroy } from 'inversify';

import { AgentWorkspaceManager } from '/@/plugin/agent-workspace/agent-workspace-manager.js';
import { Directories } from '/@/plugin/directories.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { ApiServerSettings } from '/@api/api-server-settings.js';
import { type IConfigurationNode, IConfigurationRegistry } from '/@api/configuration/models.js';
import type { IDisposable } from '/@api/disposable.js';

type OperationId = keyof operations;
type PathParams<Op extends OperationId> = operations[Op]['parameters'] extends { path: infer P }
  ? P
  : Record<string, never>;
type Responses<Op extends OperationId> = operations[Op]['responses'];
// one { status, body } per response of the operation, so a handler can only answer what the spec declares
type HandlerResult<Op extends OperationId> = {
  [S in keyof Responses<Op>]: Responses<Op>[S] extends { content: { 'application/json': infer B } }
    ? { status: S; body: B }
    : never;
}[keyof Responses<Op>];
type Handlers = { [Op in OperationId]: (params: PathParams<Op>) => Promise<HandlerResult<Op>> };

@injectable()
export class ApiServer {
  protected static readonly PORT_FILENAME = 'api-port';

  constructor(
    @inject(Directories) private directories: Directories,
    @inject(AgentWorkspaceManager) private agentWorkspaceManager: AgentWorkspaceManager,
    @inject(IConfigurationRegistry) private configurationRegistry: IConfigurationRegistry,
    @inject(OpenshellGatewayStateManager) private openshellGatewayStateManager: OpenshellGatewayStateManager,
  ) {}

  protected server: Server | undefined;
  #port = 0;
  #portFilePath: string | undefined;
  #disposed = false;
  // clients read it from the port file (owner-only) and send it as a bearer token
  #token = '';
  #configurationListener: IDisposable | undefined;
  // start and stop run one after the other so quick toggles and dispose never interleave
  protected transitions: Promise<void> = Promise.resolve();

  // starts in the background: an optional feature (port file clash, listen error) must not abort startup
  @postConstruct()
  init(): void {
    const enabledKey = `${ApiServerSettings.SectionName}.${ApiServerSettings.Enabled}`;
    const configurationNode: IConfigurationNode = {
      id: 'preferences.api.server',
      title: 'Local API server',
      type: 'object',
      properties: {
        [enabledKey]: {
          description: 'Expose a local API on 127.0.0.1 so local REST clients can list and delete sandboxes.',
          type: 'boolean',
          default: true,
        },
      },
    };
    this.configurationRegistry.registerConfigurations([configurationNode]);
    this.#configurationListener = this.configurationRegistry.onDidChangeConfiguration(event => {
      if (event.key === enabledKey) {
        this.#applyEnabled().catch((err: unknown) => console.error('API server: failed to apply the setting', err));
      }
    });
    this.#applyEnabled().catch((err: unknown) => console.error('API server: failed to start', err));
  }

  #applyEnabled(): Promise<void> {
    const enabled = this.configurationRegistry
      .getConfiguration(ApiServerSettings.SectionName)
      .get<boolean>(ApiServerSettings.Enabled);
    return this.#enqueue(() => (enabled ? this.#start() : this.#stop()));
  }

  #enqueue(transition: () => Promise<void>): Promise<void> {
    const next = this.transitions.then(transition);
    // the caller gets the error through `next`; the queue itself keeps going
    this.transitions = next.catch(() => undefined);
    return next;
  }

  async #start(): Promise<void> {
    if (this.#disposed || this.server) return;
    this.#token = randomBytes(32).toString('hex');

    const expressApp = express();
    expressApp.disable('x-powered-by');
    expressApp.use((req, res, next) => {
      if (this.isAuthorized(req.headers)) {
        next();
      } else {
        res.status(401).json({ error: 'Unauthorized' });
      }
    });

    // every route comes from the spec of @openkaiden/api-server-openapi-spec, answered by the handler of its operationId
    for (const [path, pathItem] of Object.entries(openApiSpec.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!this.isOperationId(operation.operationId)) {
          throw new Error(`API server: no handler for operation ${operation.operationId}`);
        }
        this.registerOperation(expressApp, method, path, operation.operationId, operation);
      }
    }

    // keep the JSON error contract for unknown routes and errors raised by express itself
    expressApp.use((_req, res) => {
      res.status(404).json({ error: 'Not found' });
    });
    expressApp.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      console.error('API server: request failed', err);
      // express flags client errors such as a malformed percent-encoding with status 400
      const badRequest = err instanceof Error && 'status' in err && err.status === 400;
      res.status(badRequest ? 400 : 500).json({ error: badRequest ? 'Bad request' : 'Request failed' });
    });

    const server = createServer(expressApp);

    // port 0: the OS picks a free port atomically, no check-then-bind race
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', err => console.error('API server error', err));
    this.server = server;
    // listen() on a host and port always yields an AddressInfo, the check only narrows the type
    const address = server.address();
    this.#port = address && typeof address !== 'string' ? address.port : 0;

    // recreate so a stale world-readable file (or planted symlink) never receives the token
    const portFilePath = join(this.portFileDirectory(), ApiServer.PORT_FILENAME);
    try {
      await rm(portFilePath, { force: true });
      await writeFile(portFilePath, `${this.#port}\n${this.#token}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    } catch (err: unknown) {
      // nobody could discover this server without its port file
      await this.#stop();
      throw err;
    }
    this.#portFilePath = portFilePath;
    console.log(`API server listening on 127.0.0.1:${this.#port}`);
  }

  // the packaged app publishes in the shared data directory; DevApiServer overrides it per checkout
  protected portFileDirectory(): string {
    return this.directories.getDataDirectory();
  }

  // browser requests carry an Origin and DNS-rebound ones a foreign Host: reject both, then require the bearer token
  protected isAuthorized(headers: IncomingHttpHeaders): boolean {
    if (headers.origin !== undefined) return false;
    if (headers.host !== `127.0.0.1:${this.#port}` && headers.host !== `localhost:${this.#port}`) return false;
    const expected = Buffer.from(`Bearer ${this.#token}`);
    const actual = Buffer.from(headers.authorization ?? '');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  // sandboxes are scoped by gateway in the path, like Kubernetes namespaces: the gateway is always required
  protected readonly handlers: Handlers = {
    getOpenApiSpec: async () => ({ status: 200, body: openApiSpec }),
    // the same snapshot the sandbox routes resolve gateways from
    listGateways: async () => ({
      status: 200,
      body: this.openshellGatewayStateManager.listGateways().map(({ name }) => ({ name })),
    }),
    listSandboxes: async ({ gateway }) => ({ status: 200, body: await this.listSandboxes(gateway) }),
    deleteSandbox: async ({ gateway, name }) =>
      (await this.deleteSandbox(name, gateway))
        ? { status: 200, body: { deleted: true } }
        : { status: 404, body: { error: 'Sandbox not found' } },
  };

  protected isOperationId(value: string): value is OperationId {
    return Object.hasOwn(this.handlers, value);
  }

  // the path params are validated against the spec before the handler sees them
  protected registerOperation<Op extends OperationId>(
    expressApp: Express,
    method: string,
    path: string,
    operationId: Op,
    operation: { parameters?: { name: string; in: string; schema: object }[] },
  ): void {
    const pathParams = (operation.parameters ?? []).filter(param => param.in === 'path');
    const validate: ValidateFunction<PathParams<Op>> = createValidator<PathParams<Op>>({
      type: 'object',
      required: pathParams.map(({ name }) => name),
      properties: Object.fromEntries(pathParams.map(({ name, schema }) => [name, schema])),
    });
    // express writes path params as :name where OpenAPI writes {name}
    const expressPath = path.replace(/\{(\w+)\}/g, ':$1');
    expressApp.all(expressPath, (req, res, next) => {
      // like express get(), a GET route also answers HEAD
      const requestMethod = req.method === 'HEAD' ? 'get' : req.method.toLowerCase();
      if (requestMethod !== method) {
        next();
        return;
      }
      const params: unknown = req.params;
      if (!validate(params)) {
        res.status(400).json({ error: 'Invalid path parameter' });
        return;
      }
      this.answer(res, operationId, params).catch((err: unknown) =>
        console.error(`API server: failed to answer ${operationId}`, err),
      );
    });
  }

  // express 4 ignores promises returned by handlers: errors are answered here
  protected async answer<Op extends OperationId>(
    res: Response,
    operationId: Op,
    params: PathParams<Op>,
  ): Promise<void> {
    try {
      const { status, body } = await this.handlers[operationId](params);
      res.status(Number(status)).json(body);
    } catch (err: unknown) {
      console.error(`API server: ${operationId} failed`, err);
      res.status(500).json({ error: 'Request failed' });
    }
  }

  // the manager only lists Kaiden sandboxes and decodes their source path
  protected async listSandboxes(gateway: string): Promise<components['schemas']['Sandbox'][]> {
    const gateways = await this.agentWorkspaceManager.listOpenshellSandboxes(gateway);
    return gateways.flatMap(({ gateway, sandboxes }) =>
      sandboxes.map(sandbox => ({
        id: sandbox.id,
        name: sandbox.name,
        phase: sandbox.phase,
        labels: sandbox.labels ?? {},
        resourceVersion: sandbox.resource_version,
        sourcePath: sandbox.sourcePath,
        gateway: gateway.name,
      })),
    );
  }

  // only Kaiden sandboxes are reachable; a gateway that fails to list is skipped (and logged) by the manager,
  // so its sandboxes count as missing. Returns false when the sandbox is not on that gateway
  protected async deleteSandbox(name: string, gateway: string): Promise<boolean> {
    const gateways = await this.agentWorkspaceManager.listOpenshellSandboxes(gateway);
    if (!gateways.some(entry => entry.sandboxes.some(sandbox => sandbox.name === name))) return false;
    // the manager also removes the linked secret, profile, config dir and terminals
    await this.agentWorkspaceManager.deleteOpenshellSandbox(name, gateway);
    return true;
  }

  async #removePortFile(): Promise<void> {
    const portFilePath = this.#portFilePath;
    this.#portFilePath = undefined;
    if (!portFilePath) return;
    try {
      // another instance may have replaced the file since: only remove our own
      if ((await readFile(portFilePath, 'utf-8')).split('\n')[1] === this.#token) {
        await unlink(portFilePath);
      }
    } catch (err: unknown) {
      if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
        console.error('API server: failed to remove port file', err);
      }
    }
  }

  @preDestroy()
  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#configurationListener?.dispose();
    this.#configurationListener = undefined;
    await this.#enqueue(() => this.#stop());
  }

  async #stop(): Promise<void> {
    await this.#removePortFile();

    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  }
}
