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

import { Container } from 'inversify';
import { beforeEach, expect, test } from 'vitest';
import { parse } from 'yaml';

import { type ModelRef, type RouterConfig, RouterConfigSchema } from '/@/api/router-config-schema';

import { NetworkHelper } from './network-helper';
import { RouterConfigGenerator } from './router-config-generator';
import { SemanticRouterConfigParser } from './semantic-router-config-parser';

const gpt4: ModelRef = {
  modelId: 'gpt-4',
  url: 'https://api.openai.com/v1',
  apiToken: 'sk-secret',
  useReasoning: true,
};
const llama: ModelRef = { modelId: 'llama3', url: 'http://localhost:11434/v1', useReasoning: false };

const defaultConfig: RouterConfig = RouterConfigSchema.parse({
  name: 'my-router',
  listeners: [{ address: '127.0.0.1', port: 9000, timeout: 120 }],
  routing: {
    keywords: [{ name: 'code', operator: 'OR', keywords: ['function', 'class'], caseSensitive: false }],
    decisions: [
      {
        name: 'code-decision',
        description: 'Code queries',
        priority: 10,
        rules: [{ operator: 'AND', conditions: [{ type: 'keyword', name: 'code' }], modelRefs: [gpt4] }],
      },
    ],
    defaultModelRef: llama,
  },
});

let generator: RouterConfigGenerator;

beforeEach(async () => {
  const container = new Container();
  container.bind(RouterConfigGenerator).toSelf();
  container.bind(SemanticRouterConfigParser).toSelf();
  container.bind(NetworkHelper).toSelf();
  generator = await container.getAsync(RouterConfigGenerator);
});

function generate(config: RouterConfig): Record<string, unknown> {
  return parse(generator.generate(config));
}

function withDecisions(decisions: RouterConfig['routing']['decisions']): RouterConfig {
  return { ...defaultConfig, routing: { keywords: [], decisions } };
}

test('generates the vLLM Semantic Router v0.5 configuration', () => {
  expect(generate(defaultConfig)).toEqual({
    version: 'v0.5',
    // served on every container address and the fixed container port
    listeners: [{ name: 'http-8899', address: '0.0.0.0', port: 8899, timeout: '120s' }],
    providers: {
      models: [
        {
          name: 'gpt-4',
          provider_model_id: 'gpt-4',
          backend_refs: [
            { name: 'primary', endpoint: 'api.openai.com/v1', protocol: 'https', weight: 100, api_key: 'sk-secret' },
          ],
        },
        {
          name: 'llama3',
          provider_model_id: 'llama3',
          // the host is reached through the host name of the containers
          backend_refs: [{ name: 'primary', endpoint: 'host.docker.internal:11434/v1', protocol: 'http', weight: 100 }],
        },
      ],
      defaults: { model: 'llama3' },
    },
    recipes: [
      {
        name: 'default',
        signals: {
          keywords: [{ name: 'code', operator: 'OR', keywords: ['function', 'class'], case_sensitive: false }],
        },
        decisions: [
          {
            name: 'code-decision',
            description: 'Code queries',
            priority: 10,
            rules: { operator: 'AND', conditions: [{ type: 'keyword', name: 'code' }] },
            modelRefs: [{ model: 'gpt-4', use_reasoning: true }],
          },
        ],
      },
    ],
    entrypoints: [{ model_names: ['Semantic Router my-router'], recipe: 'default', default: true }],
    global: {
      services: { router_replay: { store_backend: 'memory' } },
      plugins: [{ type: 'router_replay', configuration: { enabled: true } }],
    },
  });
});

test('omits the listener timeout and the default model when they are not set', () => {
  const generated = generate({
    ...defaultConfig,
    listeners: [{ address: '0.0.0.0', port: 0 }],
    routing: { ...defaultConfig.routing, defaultModelRef: undefined },
  }) as { listeners: unknown; providers: Record<string, unknown> };

  expect(generated.listeners).toEqual([{ name: 'http-8899', address: '0.0.0.0', port: 8899 }]);
  expect(generated.providers).not.toHaveProperty('defaults');
});

test.each([
  ['http://localhost:8000', 'host.docker.internal:8000', 'http'],
  ['http://127.0.0.1:8000/v1', 'host.docker.internal:8000/v1', 'http'],
  ['http://[::1]:8000', '[::1]:8000', 'http'],
  ['https://generativelanguage.googleapis.com', 'generativelanguage.googleapis.com', 'https'],
  ['http://my-backend:8080/openai/v1', 'my-backend:8080/openai/v1', 'http'],
])('reaches %s at endpoint %s', (url, endpoint, protocol) => {
  const generated = generate({
    ...defaultConfig,
    routing: { keywords: [], decisions: [], defaultModelRef: { modelId: 'model-a', url, useReasoning: false } },
  }) as { providers: { models: { backend_refs: unknown[] }[] } };

  expect(generated.providers.models[0]?.backend_refs).toEqual([{ name: 'primary', endpoint, protocol, weight: 100 }]);
});

test('defines a model once for references to the same model id and URL', () => {
  const generated = generate({
    ...defaultConfig,
    routing: {
      keywords: [],
      decisions: [
        { name: 'a', priority: 1, rules: [{ operator: 'AND', conditions: [], modelRefs: [gpt4] }] },
        {
          name: 'b',
          priority: 2,
          rules: [{ operator: 'AND', conditions: [], modelRefs: [{ ...gpt4, useReasoning: false }] }],
        },
      ],
      defaultModelRef: gpt4,
    },
  }) as { providers: { models: { name: string }[]; defaults: unknown } };

  expect(generated.providers.models.map(model => model.name)).toEqual(['gpt-4']);
  expect(generated.providers.defaults).toEqual({ model: 'gpt-4' });
});

test('names the models of a model id served by several URLs after the model id', () => {
  const azure: ModelRef = { ...gpt4, url: 'https://example.openai.azure.com/v1' };

  const generated = generate(
    withDecisions([{ name: 'a', priority: 1, rules: [{ operator: 'OR', conditions: [], modelRefs: [gpt4, azure] }] }]),
  ) as {
    providers: { models: { name: string; provider_model_id: string }[] };
    recipes: { decisions: { modelRefs: unknown }[] }[];
  };

  expect(generated.providers.models.map(({ name, provider_model_id }) => ({ name, provider_model_id }))).toEqual([
    { name: 'gpt-4', provider_model_id: 'gpt-4' },
    { name: 'gpt-4-2', provider_model_id: 'gpt-4' },
  ]);
  expect(generated.recipes[0]?.decisions[0]?.modelRefs).toEqual([
    { model: 'gpt-4', use_reasoning: true },
    { model: 'gpt-4-2', use_reasoning: true },
  ]);
});

test('merges the rules of a decision and names a decision without description after it', () => {
  const generated = generate(
    withDecisions([
      {
        name: 'mixed',
        priority: 5,
        rules: [
          { operator: 'OR', conditions: [{ type: 'keyword', name: 'a' }], modelRefs: [gpt4] },
          { operator: 'AND', conditions: [{ type: 'keyword', name: 'b' }], modelRefs: [llama] },
        ],
      },
    ]),
  ) as { recipes: { decisions: unknown[] }[] };

  expect(generated.recipes[0]?.decisions).toEqual([
    {
      name: 'mixed',
      description: 'mixed',
      priority: 5,
      rules: {
        operator: 'OR',
        conditions: [
          { type: 'keyword', name: 'a' },
          { type: 'keyword', name: 'b' },
        ],
      },
      modelRefs: [
        { model: 'gpt-4', use_reasoning: true },
        { model: 'llama3', use_reasoning: false },
      ],
    },
  ]);
});
