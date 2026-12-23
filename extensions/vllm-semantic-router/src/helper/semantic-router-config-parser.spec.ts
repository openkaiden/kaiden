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

import { beforeEach, describe, expect, test } from 'vitest';
import { stringify } from 'yaml';

import { SemanticRouterConfigParser } from './semantic-router-config-parser';

// the configuration Kaiden passes to the factory
const defaultConfig = {
  name: 'my-router',
  description: 'Routes code queries',
  listeners: [{ address: '127.0.0.1', port: 8899, timeout: 300 }],
  routing: {
    keywords: [{ name: 'code', operator: 'OR', keywords: ['function', 'class'], caseSensitive: false }],
    decisions: [
      {
        name: 'code-decision',
        description: 'Code queries',
        priority: 1,
        rules: [
          {
            operator: 'AND',
            conditions: [{ type: 'keyword', name: 'code' }],
            modelRefs: [
              { modelId: 'gpt-4', url: 'https://api.openai.com/v1', apiToken: 'sk-secret', useReasoning: true },
            ],
          },
        ],
      },
    ],
    defaultModelRef: { modelId: 'llama3', url: 'http://localhost:11434/v1', useReasoning: false },
  },
};

function configWithListeners(listeners: unknown[]): string {
  return stringify({ ...defaultConfig, listeners });
}

function configWithModelUrl(url: string): string {
  return stringify({
    ...defaultConfig,
    routing: { ...defaultConfig.routing, defaultModelRef: { modelId: 'model-a', url, useReasoning: false } },
  });
}

let parser: SemanticRouterConfigParser;

beforeEach(() => {
  parser = new SemanticRouterConfigParser();
});

describe('validateName', () => {
  test.each([
    ['', 'name must not be empty'],
    ['   ', 'name must not be empty'],
    ['a'.repeat(256), 'name must not exceed 255 characters'],
    ['..', 'name must not end with a dot or a space'],
    ['.', 'name must not end with a dot or a space'],
    ['my-router.', 'name must not end with a dot or a space'],
    ['my-router ', 'name must not end with a dot or a space'],
    ['../escape', 'control characters'],
    ['nested/router', 'control characters'],
    ['back\\slash', 'control characters'],
    ['a:b', 'control characters'],
    ['what?', 'control characters'],
    ['star*', 'control characters'],
    ['tab\there', 'control characters'],
    ['CON', 'name is a reserved system name'],
    ['nul.txt', 'name is a reserved system name'],
    ['com1', 'name is a reserved system name'],
  ])('rejects invalid name %j', (name, reason) => {
    expect(() => parser.validateName(name)).toThrow(`Invalid semantic router name '${name}': `);
    expect(() => parser.validateName(name)).toThrow(reason);
  });

  test.each(['my-router', 'My Router_2', 'router.v1', 'console', 'com10'])('accepts valid name %j', name => {
    expect(() => parser.validateName(name)).not.toThrow();
  });
});

describe('parseConfig', () => {
  test('returns the parsed configuration', () => {
    expect(parser.parseConfig(stringify(defaultConfig))).toEqual(defaultConfig);
  });

  test('accepts a configuration without default model, description or timeout', () => {
    const config = {
      name: 'my-router',
      listeners: [{ address: '0.0.0.0', port: 0 }],
      routing: { keywords: [], decisions: [] },
    };

    expect(parser.parseConfig(stringify(config))).toEqual(config);
  });

  test.each([
    ['invalid YAML', 'routing: [unclosed', 'Invalid semantic router configuration'],
    [
      'a configuration missing required fields',
      stringify({ name: 'my-router' }),
      'Invalid semantic router configuration',
    ],
    ['a listener with wrong field types', configWithListeners([{ address: '127.0.0.1', port: '8899' }]), 'port'],
    [
      'an unresolved model reference',
      stringify({
        ...defaultConfig,
        routing: {
          ...defaultConfig.routing,
          defaultModelRef: { providerId: 'openai', connectionId: 'conn-1', label: 'gpt-4', useReasoning: false },
        },
      }),
      'modelId',
    ],
  ])('rejects %s', (_label, config, message) => {
    expect(() => parser.parseConfig(config)).toThrow('Invalid semantic router configuration');
    expect(() => parser.parseConfig(config)).toThrow(message);
  });

  test.each([
    ['no listener', [], 'exactly one listener is required, found 0'],
    [
      'several listeners',
      [
        { address: '127.0.0.1', port: 8899 },
        { address: '127.0.0.1', port: 8900 },
      ],
      'exactly one listener is required, found 2',
    ],
    ['a host name as address', [{ address: 'localhost', port: 8899 }], `listener address 'localhost'`],
    ['a privileged port', [{ address: '127.0.0.1', port: 80 }], 'listener port 80 must be between'],
    ['a port above 65535', [{ address: '127.0.0.1', port: 70000 }], 'listener port 70000'],
    ['a zero timeout', [{ address: '127.0.0.1', port: 8899, timeout: 0 }], 'listener timeout 0'],
  ])('rejects %s', (_label, listeners, message) => {
    expect(() => parser.parseConfig(configWithListeners(listeners))).toThrow(message);
  });

  test.each([
    ['an automatic port', { address: '127.0.0.1', port: -1 }],
    ['an IPv6 address', { address: '::1', port: 8899 }],
    ['a timeout', { address: '0.0.0.0', port: 65535, timeout: 120 }],
  ])('accepts a listener with %s', (_label, listener) => {
    expect(() => parser.parseConfig(configWithListeners([listener]))).not.toThrow();
  });

  test.each([
    ['not-a-url', 'expected an http or https URL'],
    ['grpc://host:8000', 'expected an http or https URL'],
    ['localhost:8000', 'expected an http or https URL'],
  ])('rejects model URL %j', (url, reason) => {
    expect(() => parser.parseConfig(configWithModelUrl(url))).toThrow(
      `model 'model-a' has invalid URL '${url}': ${reason}`,
    );
  });

  test('checks the URL of the model references of the decisions', () => {
    const config = {
      ...defaultConfig,
      routing: {
        ...defaultConfig.routing,
        decisions: [
          {
            name: 'broken-decision',
            priority: 1,
            rules: [
              {
                operator: 'AND',
                conditions: [],
                modelRefs: [{ modelId: 'broken', url: 'ftp://host', useReasoning: false }],
              },
            ],
          },
        ],
      },
    };

    expect(() => parser.parseConfig(stringify(config))).toThrow(`model 'broken' has invalid URL 'ftp://host'`);
  });
});

describe('parseModelUrl', () => {
  test.each([
    'http://localhost:8000',
    'https://api.openai.com/v1',
    'https://generativelanguage.googleapis.com',
    'http://[::1]:11434/v1',
  ])('parses %s', url => {
    expect(parser.parseModelUrl({ modelId: 'model-a', url, useReasoning: false }).href).toBe(new URL(url).href);
  });
});
