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

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { InferenceProviderConnection } from '@openkaiden/api';
import { inject, injectable } from 'inversify';
import { stringify } from 'yaml';

import { IPCHandle } from '/@/plugin/api.js';
import { Directories } from '/@/plugin/directories.js';
import { ProviderRegistry } from '/@/plugin/provider-registry.js';
import { SafeStorageRegistry } from '/@/plugin/safe-storage/safe-storage-registry.js';
import { SecretManager } from '/@/plugin/secret-manager/secret-manager.js';
import { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { ModelRef, SemanticRouterConfigInfo, SemanticRouterInfo } from '/@api/semantic-router-info.js';
import { SemanticRouterConfigSchema } from '/@api/semantic-router-info.js';

// a model reference as passed to the semantic router factory
interface ResolvedModelRef {
  modelId: string;
  url: string;
  apiToken?: string;
  useReasoning: boolean;
}

@injectable()
export class SemanticRouterManager {
  private configs: Map<string, SemanticRouterInfo> = new Map();

  constructor(
    @inject(ApiSenderType) private readonly apiSender: ApiSenderType,
    @inject(IPCHandle) private readonly ipcHandle: IPCHandle,
    @inject(Directories) private readonly directories: Directories,
    @inject(ProviderRegistry) private readonly providerRegistry: ProviderRegistry,
    @inject(SecretManager) private readonly secretManager: SecretManager,
    @inject(SafeStorageRegistry) private readonly safeStorageRegistry: SafeStorageRegistry,
  ) {}

  async init(): Promise<void> {
    const dir = this.directories.getSemanticRoutersDirectory();
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }

    await this.loadFromDisk();

    this.providerRegistry.onDidSetConnectionFactory(e => {
      if (e.type === 'semanticRouter') {
        this.processUninstantiatedConfigs().catch((e: unknown) => {
          console.error('Failed to process uninstantiated semantic router configs', e);
        });
      }
    });

    this.ipcHandle('semantic-router-manager:list', async (): Promise<SemanticRouterInfo[]> => {
      return this.list();
    });

    this.ipcHandle(
      'semantic-router-manager:findByName',
      async (_listener: unknown, name: string): Promise<SemanticRouterInfo | undefined> => {
        return this.findByName(name);
      },
    );

    this.ipcHandle(
      'semantic-router-manager:create',
      async (_listener: unknown, config: SemanticRouterConfigInfo): Promise<SemanticRouterInfo> => {
        return this.create(config);
      },
    );

    this.ipcHandle('semantic-router-manager:remove', async (_listener: unknown, name: string): Promise<void> => {
      return this.remove(name);
    });
  }

  list(): SemanticRouterInfo[] {
    return Array.from(this.configs.values());
  }

  findByName(name: string): SemanticRouterInfo | undefined {
    return this.configs.get(name);
  }

  async create(config: SemanticRouterConfigInfo): Promise<SemanticRouterInfo> {
    const parsed = {
      ...SemanticRouterConfigSchema.parse(config),
      name: this.getSafeName(config.name),
    };

    if (this.configs.has(parsed.name)) {
      throw new Error(`Semantic router "${parsed.name}" already exists`);
    }
    await this.saveToDisk(parsed);

    const entry: SemanticRouterInfo = { ...parsed };
    this.configs.set(parsed.name, entry);

    const factoryResult = this.providerRegistry.getSemanticRouterFactory();
    if (factoryResult) {
      try {
        const semanticRouter = await factoryResult.factory.create({
          name: parsed.name,
          config: await this.toFactoryConfig(parsed),
        });
        entry.connection = {
          providerInternalId: factoryResult.internalId,
          connectionId: semanticRouter.connectionId,
        };
      } catch (err: unknown) {
        this.configs.delete(parsed.name);
        await rm(this.getFilePath(parsed.name));
        throw err;
      }
    }

    this.apiSender.send('semantic-router-update');
    return entry;
  }

  async remove(name: string): Promise<void> {
    if (!this.configs.has(name)) {
      throw new Error(`Semantic router "${name}" not found`);
    }
    await rm(this.getFilePath(name));
    this.configs.delete(name);
    this.apiSender.send('semantic-router-update');
    await this.providerRegistry.deleteInferenceConnectionBySemanticRouter(name);
  }

  private async tryInstantiate(entry: SemanticRouterInfo): Promise<void> {
    const result = this.providerRegistry.getSemanticRouterFactory();
    if (result) {
      try {
        const connection = await result.factory.create({ name: entry.name, config: await this.toFactoryConfig(entry) });
        entry.connection = {
          providerInternalId: result.internalId,
          connectionId: connection.connectionId,
        };
      } catch (err: unknown) {
        console.error('Failed to create semantic router', err);
        /* empty */
      }
    }
  }

  async processUninstantiatedConfigs(): Promise<void> {
    for (const [, entry] of this.configs) {
      if (!entry.connection) {
        await this.tryInstantiate(entry);
      }
    }
  }

  /**
   * The configuration passed to the semantic router factory, as YAML: the router configuration with each model
   * reference resolved to the model id, the endpoint of its connection and, when it has one, its API token.
   * @throws Error when a model reference cannot be resolved
   */
  async toFactoryConfig(config: SemanticRouterConfigInfo): Promise<string> {
    const { defaultModelRef, ...routing } = config.routing;
    const factoryConfig = {
      ...config,
      routing: {
        ...routing,
        decisions: await Promise.all(
          config.routing.decisions.map(async decision => ({
            ...decision,
            rules: await Promise.all(
              decision.rules.map(async rule => ({
                ...rule,
                modelRefs: await Promise.all(rule.modelRefs.map(ref => this.resolveModelRef(ref))),
              })),
            ),
          })),
        ),
        ...(defaultModelRef && { defaultModelRef: await this.resolveModelRef(defaultModelRef) }),
      },
    };
    return stringify(factoryConfig);
  }

  private async getApiKey(connection: InferenceProviderConnection, providerId: string): Promise<string | undefined> {
    const provider = this.providerRegistry.getProvider(providerId);
    const { config, connectionProperties } = this.secretManager.getConnectionProperties(connection, provider);
    const configKeys = connectionProperties
      .filter(([fullKey, _schema]) => !fullKey.endsWith('._type') && !fullKey.endsWith('._flags'))
      .filter(([_fullKey, schema]) => schema.format === 'password');
    if (configKeys.length > 0) {
      const name = configKeys[0]?.[0];
      if (name !== undefined) {
        const secretName = config.get<string>(name);
        if (secretName !== undefined) {
          const extensionStorage = this.safeStorageRegistry.getExtensionStorage(provider.extensionId);
          return extensionStorage.get(secretName);
        }
      }
    }
    return undefined;
  }

  private async resolveModelRef(ref: ModelRef): Promise<ResolvedModelRef> {
    let connection: InferenceProviderConnection;
    try {
      connection = this.providerRegistry.getInferenceConnection(ref.providerId, ref.connectionId);
    } catch (err: unknown) {
      throw new Error(
        `Cannot resolve model '${ref.label}': connection '${ref.connectionId}' of provider '${ref.providerId}' not found`,
        { cause: err },
      );
    }
    if (!connection.endpoint) {
      throw new Error(`Cannot resolve model '${ref.label}': connection '${ref.connectionId}' has no endpoint`);
    }
    const apiToken = await this.getApiKey(connection, ref.providerId);
    return {
      modelId: ref.label,
      url: connection.endpoint,
      ...(apiToken !== undefined && { apiToken }),
      useReasoning: ref.useReasoning,
    };
  }

  private async loadFromDisk(): Promise<void> {
    const dir = this.directories.getSemanticRoutersDirectory();
    if (!existsSync(dir)) {
      return;
    }
    const entries = await readdir(dir);
    for (const entry of entries) {
      if (!entry.endsWith('.json')) {
        continue;
      }
      try {
        const raw = await readFile(join(dir, entry), 'utf-8');
        const config = SemanticRouterConfigSchema.parse(JSON.parse(raw));
        this.configs.set(config.name, config);
      } catch (e: unknown) {
        console.error(`Failed to load semantic router configuration file "${entry}"`, e);
      }
    }
  }

  private async saveToDisk(config: SemanticRouterConfigInfo): Promise<void> {
    await writeFile(this.getFilePath(config.name), JSON.stringify(config, undefined, 2) + '\n', 'utf-8');
  }

  private getSafeName(input: string): string {
    const normalized = input.trim().replace(/[\\/]/g, '-');
    if (!normalized || normalized === '.' || normalized === '..' || basename(normalized) !== normalized) {
      throw new Error('Invalid semantic router name');
    }
    return normalized;
  }

  private getFilePath(name: string): string {
    const safeName = this.getSafeName(name);
    return join(this.directories.getSemanticRoutersDirectory(), `${safeName}.json`);
  }
}
