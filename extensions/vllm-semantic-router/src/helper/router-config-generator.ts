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

import { isIPv6 } from 'node:net';

import { inject, injectable } from 'inversify';
import { stringify } from 'yaml';

import type { ModelRef, RouterConfig } from '/@/api/router-config-schema';
import { SemanticRouterPort } from '/@/api/semantic-router-container-info';
import { NetworkHelper } from '/@/helper/network-helper';
import { SemanticRouterConfigParser } from '/@/helper/semantic-router-config-parser';

/**
 * Generates the vLLM Semantic Router configuration (schema v0.5) of a router created in Kaiden.
 */
@injectable()
export class RouterConfigGenerator {
  private static readonly RECIPE = 'default';

  @inject(SemanticRouterConfigParser)
  private configParser: SemanticRouterConfigParser;

  @inject(NetworkHelper)
  private networkHelper: NetworkHelper;

  /**
   * - the listener is served on every container address and a fixed container port; the listener address and port
   *   chosen by the user are where this port is published on the host
   * - each distinct model (model id and URL) is a model of the router, reached from the container
   * - the keyword groups and decisions form the default recipe, which serves the model of the inference connection
   */
  generate(config: RouterConfig): string {
    const modelNames = this.getModelNames(config);
    // parseConfig already ensured exactly one listener
    const [{ timeout }] = config.listeners;
    const { keywords, decisions, defaultModelRef } = config.routing;

    return stringify({
      version: 'v0.5',
      listeners: [
        {
          name: `http-${SemanticRouterPort.ROUTER_LISTEN}`,
          address: '0.0.0.0',
          port: SemanticRouterPort.ROUTER_LISTEN,
          ...(timeout !== undefined && { timeout: `${timeout}s` }),
        },
      ],
      providers: {
        models: Array.from(modelNames.entries()).map(([name, ref]) => this.toModel(name, ref)),
        ...(defaultModelRef && { defaults: { model: this.getModelName(modelNames, defaultModelRef) } }),
      },
      recipes: [
        {
          name: RouterConfigGenerator.RECIPE,
          signals: {
            keywords: keywords.map(group => ({
              name: group.name,
              operator: group.operator,
              keywords: group.keywords,
              case_sensitive: group.caseSensitive,
            })),
          },
          decisions: decisions.map(decision => ({
            name: decision.name,
            description: decision.description ?? decision.name,
            priority: decision.priority,
            rules: {
              operator: decision.rules[0]?.operator ?? 'AND',
              conditions: decision.rules.flatMap(rule => rule.conditions.map(({ type, name }) => ({ type, name }))),
            },
            modelRefs: decision.rules.flatMap(rule =>
              rule.modelRefs.map(ref => ({
                model: this.getModelName(modelNames, ref),
                use_reasoning: ref.useReasoning,
              })),
            ),
          })),
        },
      ],
      // requests for the model of the inference connection are routed by the default recipe
      entrypoints: [
        { model_names: [`Semantic Router ${config.name}`], recipe: RouterConfigGenerator.RECIPE, default: true },
      ],
      global: {
        services: { router_replay: { store_backend: 'memory' } },
        plugins: [{ type: 'router_replay', configuration: { enabled: true } }],
      },
    });
  }

  // the router model of each distinct model reference: its model id, made unique when several URLs serve it
  private getModelNames(config: RouterConfig): Map<string, ModelRef> {
    const { decisions, defaultModelRef } = config.routing;
    const refs = decisions.flatMap(decision => decision.rules.flatMap(rule => rule.modelRefs));
    if (defaultModelRef) {
      refs.push(defaultModelRef);
    }
    const names = new Map<string, ModelRef>();
    for (const ref of refs) {
      if (this.findModelName(names, ref) !== undefined) {
        continue;
      }
      let name = ref.modelId;
      let index = 2;
      while (names.has(name)) {
        name = `${ref.modelId}-${index}`;
        index++;
      }
      names.set(name, ref);
    }
    return names;
  }

  private findModelName(names: Map<string, ModelRef>, ref: ModelRef): string | undefined {
    return Array.from(names.entries()).find(([, known]) => known.modelId === ref.modelId && known.url === ref.url)?.[0];
  }

  private getModelName(names: Map<string, ModelRef>, ref: ModelRef): string {
    // every reference was named by getModelNames
    return this.findModelName(names, ref) ?? ref.modelId;
  }

  private toModel(name: string, ref: ModelRef): Record<string, unknown> {
    // parseConfig already validated the URL
    const url = this.configParser.parseModelUrl(ref);
    // backends on the host (localhost) are reached through the host name the containers resolve to the host
    const hostname = this.networkHelper.convertHost(url.hostname.replace(/^\[(.*)\]$/, '$1'));
    const host = isIPv6(hostname) ? `[${hostname}]` : hostname;
    const port = url.port ? `:${url.port}` : '';
    const path = url.pathname === '/' ? '' : url.pathname;
    return {
      name,
      provider_model_id: ref.modelId,
      backend_refs: [
        {
          name: 'primary',
          endpoint: `${host}${port}${path}`,
          protocol: url.protocol.replace(':', ''),
          weight: 100,
          ...(ref.apiToken !== undefined && { api_key: ref.apiToken }),
        },
      ],
    };
  }
}
