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

import assert from 'node:assert';

import {
  NetworkAccessPreset,
  NetworkEnforcementMode,
  ProviderCredentialRefreshStrategy,
  ProviderProfileCategory,
} from '@ai-openshell/sdk/raw';
import type {
  OpenShellCLI,
  OpenShellGateway,
  OpenShellGatewayWillStartEvent,
  ProviderConnectionStatus,
  ProviderProfile,
} from '@openkaiden/api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';

import { CancellationTokenSource } from './cancellation-token.js';
import { OpenShellRegistry } from './openshell-registry.js';
import { Properties } from './util/properties.js';

const apiSender: ApiSenderType = {
  send: vi.fn(),
  receive: vi.fn(),
};

const properties = new Properties();

class TestOpenShellRegistry extends OpenShellRegistry {
  lookup(enumObj: Record<string, number | string>, keyTransform?: (key: string) => string): Map<string, number> {
    return super.buildEnumLookup(enumObj, keyTransform);
  }
}

let registry: TestOpenShellRegistry;

function createGateway(overrides?: Partial<OpenShellGateway>): OpenShellGateway {
  return {
    id: 'gw-1',
    name: 'Test Gateway',
    endpoint: 'https://localhost:17670',
    status: () => 'started',
    features: { supportMount: false },
    ...overrides,
  };
}

function createCLI(overrides?: Partial<OpenShellCLI>): OpenShellCLI {
  return {
    sandbox: {
      list: vi.fn(),
      delete: vi.fn(),
      connect: vi.fn(),
      enableV2Provider: vi.fn(),
    },
    provider: {
      list: vi.fn(),
      delete: vi.fn(),
      create: vi.fn(),
    },
    inference: {
      set: vi.fn(),
    },
    ...overrides,
  };
}

function createProfile(overrides?: Partial<ProviderProfile>): ProviderProfile {
  return {
    id: 'profile-1',
    displayName: 'Test Profile',
    description: 'A test profile',
    credentials: [
      {
        name: 'api_key',
        required: true,
        description: 'API Key',
        envVars: ['API_KEY'],
      },
    ],
    ...overrides,
  } as unknown as ProviderProfile;
}

beforeEach(() => {
  vi.resetAllMocks();
  registry = new TestOpenShellRegistry(apiSender, properties);
});

afterEach(() => {
  registry.dispose();
});

describe('buildEnumLookup', () => {
  test('converts string-keyed enum entries to a lowercase lookup map', () => {
    const result = registry.lookup({ FOO: 1, BAR: 2 });
    expect(result.get('foo')).toBe(1);
    expect(result.get('bar')).toBe(2);
  });

  test('excludes numeric reverse-mapping entries', () => {
    const result = registry.lookup({ FOO: 1, '1': 'FOO' });
    expect(result.size).toBe(1);
    expect(result.get('foo')).toBe(1);
  });

  test('applies custom keyTransform after lowercasing', () => {
    const result = registry.lookup({ READ_ONLY: 1, READ_WRITE: 2 }, k => k.replaceAll('_', '-'));
    expect(result.get('read-only')).toBe(1);
    expect(result.get('read-write')).toBe(2);
    expect(result.has('read_only')).toBe(false);
  });
});

describe('OpenShellRegistry', () => {
  describe('registerGateway', () => {
    test('sends openshell-registry:gateway-update event via apiSender', () => {
      registry.registerGateway(createGateway());

      expect(apiSender.send).toHaveBeenCalledWith('openshell-registry:gateway-update');
    });

    test('fires onDidRegisterGateway event with the gateway', () => {
      const listener = vi.fn();
      registry.onDidRegisterGateway(listener);

      const gateway = createGateway();
      registry.registerGateway(gateway);

      expect(listener).toHaveBeenCalledWith(gateway);
    });

    test('throws when registering duplicate gateway id', () => {
      registry.registerGateway(createGateway());

      expect(() => registry.registerGateway(createGateway())).toThrow(
        `OpenShell gateway with id 'gw-1' is already registered`,
      );
    });

    test('returns a Disposable that removes the gateway', () => {
      const disposable = registry.registerGateway(createGateway());

      expect(registry.getGateways()).toHaveLength(1);

      disposable.dispose();

      expect(registry.getGateways()).toHaveLength(0);
    });

    test('dispose sends openshell-registry:gateway-update event', () => {
      const disposable = registry.registerGateway(createGateway());

      disposable.dispose();

      expect(apiSender.send).toHaveBeenCalledTimes(2);
      expect(apiSender.send).toHaveBeenNthCalledWith(2, 'openshell-registry:gateway-update');
    });

    test('dispose fires onDidUnregisterGateway event', () => {
      const listener = vi.fn();
      registry.onDidUnregisterGateway(listener);

      const gateway = createGateway();
      const disposable = registry.registerGateway(gateway);
      disposable.dispose();

      expect(listener).toHaveBeenCalledWith(gateway);
    });
  });

  describe('gateway lifecycle events', () => {
    test('fireWillStartGateway waits for every waitUntil promise', async () => {
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const token = new CancellationTokenSource().token;
      registry.onWillStartGateway(e => e.waitUntil(first.promise));
      registry.onWillStartGateway(e => e.waitUntil(second.promise));
      let settled = false;

      const firing = registry.fireWillStartGateway('kaiden-local', token).then(() => (settled = true));
      first.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      second.resolve();
      await firing;

      expect(settled).toBe(true);
    });

    test('fireWillStartGateway gives listeners the gateway id and token', async () => {
      const listener = vi.fn();
      const token = new CancellationTokenSource().token;
      registry.onWillStartGateway(listener);

      await registry.fireWillStartGateway('kaiden-local', token);

      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ id: 'kaiden-local', token }));
    });

    test('fireWillStartGateway returns the variables set by every listener', async () => {
      registry.onWillStartGateway(e => {
        e.env['SYNC'] = 'sync';
      });
      registry.onWillStartGateway(e =>
        e.waitUntil(
          Promise.resolve().then(() => {
            e.env['ASYNC'] = 'async';
          }),
        ),
      );

      const env = await registry.fireWillStartGateway('kaiden-local', new CancellationTokenSource().token);

      expect(env).toEqual({ SYNC: 'sync', ASYNC: 'async' });
    });

    test('fireWillStartGateway rejects when a waitUntil promise rejects', async () => {
      registry.onWillStartGateway(e => e.waitUntil(Promise.resolve()));
      registry.onWillStartGateway(e => e.waitUntil(Promise.reject(new Error('service failed'))));

      await expect(registry.fireWillStartGateway('kaiden-local', new CancellationTokenSource().token)).rejects.toThrow(
        'service failed',
      );
    });

    test('waitUntil throws once the event has been delivered', async () => {
      const events: OpenShellGatewayWillStartEvent[] = [];
      registry.onWillStartGateway(e => events.push(e));

      await registry.fireWillStartGateway('kaiden-local', new CancellationTokenSource().token);

      const [event] = events;
      assert(event);
      expect(() => event.waitUntil(Promise.resolve())).toThrow('waitUntil can only be called synchronously');
    });

    test('fireDidStopGateway gives listeners the gateway id', () => {
      const listener = vi.fn();
      registry.onDidStopGateway(listener);

      registry.fireDidStopGateway('kaiden-local');

      expect(listener).toHaveBeenCalledWith({ id: 'kaiden-local' });
    });
  });

  describe('getGateways', () => {
    test('returns empty array when no gateways registered', () => {
      expect(registry.getGateways()).toEqual([]);
    });

    test('returns registered gateways', () => {
      const gateway = createGateway();
      registry.registerGateway(gateway);

      const gateways = registry.getGateways();
      expect(gateways).toHaveLength(1);
      expect(gateways[0]!.id).toBe('gw-1');
    });

    test('returns multiple gateways', () => {
      registry.registerGateway(createGateway({ id: 'gw-1', name: 'Gateway 1' }));
      registry.registerGateway(createGateway({ id: 'gw-2', name: 'Gateway 2' }));

      expect(registry.getGateways()).toHaveLength(2);
    });
  });

  describe('registerCLI', () => {
    test('sends openshell-registry:cli-update event via apiSender', () => {
      registry.registerCLI(createCLI());

      expect(apiSender.send).toHaveBeenCalledWith('openshell-registry:cli-update');
    });

    test('fires onDidRegisterCLI event with the CLI', () => {
      const listener = vi.fn();
      registry.onDidRegisterCLI(listener);

      const cli = createCLI();
      registry.registerCLI(cli);

      expect(listener).toHaveBeenCalledWith(cli);
    });

    test('returns a Disposable that removes the CLI', () => {
      const disposable = registry.registerCLI(createCLI());

      expect(registry.getCLIs()).toHaveLength(1);

      disposable.dispose();

      expect(registry.getCLIs()).toHaveLength(0);
    });

    test('dispose sends openshell-registry:cli-update event', () => {
      const disposable = registry.registerCLI(createCLI());

      disposable.dispose();

      expect(apiSender.send).toHaveBeenCalledTimes(2);
      expect(apiSender.send).toHaveBeenNthCalledWith(2, 'openshell-registry:cli-update');
    });

    test('dispose fires onDidUnregisterCLI event', () => {
      const listener = vi.fn();
      registry.onDidUnregisterCLI(listener);

      const cli = createCLI();
      const disposable = registry.registerCLI(cli);
      disposable.dispose();

      expect(listener).toHaveBeenCalledWith(cli);
    });

    test('allows registering multiple CLIs', () => {
      registry.registerCLI(createCLI());
      registry.registerCLI(createCLI());

      expect(registry.getCLIs()).toHaveLength(2);
    });
  });

  describe('getCLIs', () => {
    test('returns empty array when no CLIs registered', () => {
      expect(registry.getCLIs()).toEqual([]);
    });
  });

  describe('registerProfile', () => {
    test('sends openshell-registry:profile-update event via apiSender', () => {
      registry.registerProfile(createProfile());

      expect(apiSender.send).toHaveBeenCalledWith('openshell-registry:profile-update');
    });

    test('fires onDidRegisterProfile event with the profile', () => {
      const listener = vi.fn();
      registry.onDidRegisterProfile(listener);

      const profile = createProfile();
      registry.registerProfile(profile);

      expect(listener).toHaveBeenCalledWith(profile);
    });

    test('throws when registering duplicate profile id', () => {
      registry.registerProfile(createProfile());

      expect(() => registry.registerProfile(createProfile())).toThrow(
        `OpenShell profile with id 'profile-1' is already registered`,
      );
    });

    test('returns a Disposable that removes the profile', () => {
      const disposable = registry.registerProfile(createProfile());

      expect(registry.getProfiles()).toHaveLength(1);

      disposable.dispose();

      expect(registry.getProfiles()).toHaveLength(0);
    });

    test('dispose sends openshell-registry:profile-update event', () => {
      const disposable = registry.registerProfile(createProfile());

      disposable.dispose();

      expect(apiSender.send).toHaveBeenCalledTimes(2);
      expect(apiSender.send).toHaveBeenNthCalledWith(2, 'openshell-registry:profile-update');
    });

    test('dispose fires onDidUnregisterProfile event', () => {
      const listener = vi.fn();
      registry.onDidUnregisterProfile(listener);

      const profile = createProfile();
      const disposable = registry.registerProfile(profile);
      disposable.dispose();

      expect(listener).toHaveBeenCalledWith(profile);
    });

    test('allows registering multiple profiles with different ids', () => {
      registry.registerProfile(createProfile({ id: 'profile-1' }));
      registry.registerProfile(createProfile({ id: 'profile-2' }));

      expect(registry.getProfiles()).toHaveLength(2);
    });

    test('accepts a YAML string and registers the parsed profile', () => {
      const yaml = `id: my-provider\ndisplay_name: My Provider\n`;

      registry.registerProfile(yaml);

      const profiles = registry.getProfiles();
      expect(profiles).toHaveLength(1);
      expect(profiles[0]!.id).toBe('my-provider');
      expect(profiles[0]!.displayName).toBe('My Provider');
    });

    test('accepts YAML string with description and credentials', () => {
      const yaml = [
        'id: openai',
        'display_name: OpenAI',
        'description: OpenAI API provider',
        'credentials:',
        '  - name: api_key',
        '    required: true',
        '    description: API Key',
        '    env_vars:',
        '      - OPENAI_API_KEY',
      ].join('\n');

      registry.registerProfile(yaml);

      const profiles = registry.getProfiles();
      expect(profiles).toHaveLength(1);
      expect(profiles[0]!.id).toBe('openai');
      expect(profiles[0]!.displayName).toBe('OpenAI');
      expect(profiles[0]!.description).toBe('OpenAI API provider');
      expect(profiles[0]!.credentials).toHaveLength(1);
      expect(profiles[0]!.credentials[0]!.name).toBe('api_key');
      expect(profiles[0]!.credentials[0]!.required).toBe(true);
      expect(profiles[0]!.credentials[0]!.envVars).toEqual(['OPENAI_API_KEY']);
    });

    test.each([
      ['unspecified', ProviderProfileCategory.UNSPECIFIED],
      ['other', ProviderProfileCategory.OTHER],
      ['inference', ProviderProfileCategory.INFERENCE],
      ['agent', ProviderProfileCategory.AGENT],
      ['source_control', ProviderProfileCategory.SOURCE_CONTROL],
      ['messaging', ProviderProfileCategory.MESSAGING],
      ['data', ProviderProfileCategory.DATA],
      ['knowledge', ProviderProfileCategory.KNOWLEDGE],
    ])('parses category %s', (yamlValue, expected) => {
      const yaml = `id: cat-test\ndisplay_name: Test\ncategory: ${yamlValue}\n`;
      registry.registerProfile(yaml);
      const profile = registry.getProfiles()[0];
      assert(profile);
      expect(profile.category).toBe(expected);
    });

    test.each([
      ['unspecified', ProviderCredentialRefreshStrategy.UNSPECIFIED],
      ['static', ProviderCredentialRefreshStrategy.STATIC],
      ['external', ProviderCredentialRefreshStrategy.EXTERNAL],
      ['oauth2_refresh_token', ProviderCredentialRefreshStrategy.OAUTH2_REFRESH_TOKEN],
      ['oauth2_client_credentials', ProviderCredentialRefreshStrategy.OAUTH2_CLIENT_CREDENTIALS],
      ['google_service_account_jwt', ProviderCredentialRefreshStrategy.GOOGLE_SERVICE_ACCOUNT_JWT],
      ['aws_sts_assume_role', ProviderCredentialRefreshStrategy.AWS_STS_ASSUME_ROLE],
    ])('parses credential refresh strategy %s', (yamlValue, expected) => {
      const yaml = [
        'id: strategy-test',
        'display_name: Test',
        'credentials:',
        '  - refresh:',
        `      strategy: ${yamlValue}`,
      ].join('\n');
      registry.registerProfile(yaml);
      const profile = registry.getProfiles()[0];
      assert(profile);
      expect(profile.credentials[0]?.refresh?.strategy).toBe(expected);
    });

    test.each([
      ['unspecified', NetworkEnforcementMode.UNSPECIFIED],
      ['enforce', NetworkEnforcementMode.ENFORCE],
      ['audit', NetworkEnforcementMode.AUDIT],
    ])('parses enforcement mode %s', (yamlValue, expected) => {
      const yaml = ['id: enforcement-test', 'display_name: Test', 'endpoints:', `  - enforcement: ${yamlValue}`].join(
        '\n',
      );
      registry.registerProfile(yaml);
      const profile = registry.getProfiles()[0];
      assert(profile);
      expect(profile.endpoints[0]?.enforcement).toBe(expected);
    });

    test.each([
      ['unspecified', NetworkAccessPreset.UNSPECIFIED],
      ['read-only', NetworkAccessPreset.READ_ONLY],
      ['read-write', NetworkAccessPreset.READ_WRITE],
      ['full', NetworkAccessPreset.FULL],
    ])('parses network access preset %s', (yamlValue, expected) => {
      const yaml = ['id: access-test', 'display_name: Test', 'endpoints:', `  - access: ${yamlValue}`].join('\n');
      registry.registerProfile(yaml);
      const profile = registry.getProfiles()[0];
      assert(profile);
      expect(profile.endpoints[0]?.access).toBe(expected);
    });

    test('uses the unspecified enum value for unknown field names', () => {
      const yaml = [
        'id: provider-with-unknown-enums',
        'display_name: Provider with unknown enums',
        'category: unknown',
        'credentials:',
        '  - refresh:',
        '      strategy: unknown',
        'endpoints:',
        '  - enforcement: unknown',
        '    access: unknown',
      ].join('\n');

      registry.registerProfile(yaml);

      const profile = registry.getProfiles()[0];
      assert(profile);
      expect(profile.category).toBe(ProviderProfileCategory.UNSPECIFIED);
      expect(profile.credentials[0]?.refresh?.strategy).toBe(ProviderCredentialRefreshStrategy.UNSPECIFIED);
      expect(profile.endpoints[0]?.enforcement).toBe(NetworkEnforcementMode.UNSPECIFIED);
      expect(profile.endpoints[0]?.access).toBe(NetworkAccessPreset.UNSPECIFIED);
    });

    test('throws when YAML is missing required id field', () => {
      const yaml = `display_name: My Provider\n`;

      expect(() => registry.registerProfile(yaml)).toThrow();
    });

    test('throws when YAML is missing required display_name field', () => {
      const yaml = `id: my-provider\n`;

      expect(() => registry.registerProfile(yaml)).toThrow();
    });

    test('throws on invalid YAML syntax', () => {
      const yaml = `{invalid: yaml: [`;

      expect(() => registry.registerProfile(yaml)).toThrow();
    });

    test('throws when YAML profile has duplicate id', () => {
      registry.registerProfile(createProfile({ id: 'dup' }));

      const yaml = `id: dup\ndisplay_name: Duplicate\n`;

      expect(() => registry.registerProfile(yaml)).toThrow(`OpenShell profile with id 'dup' is already registered`);
    });
  });

  describe('getProfiles', () => {
    test('returns empty array when no profiles registered', () => {
      expect(registry.getProfiles()).toEqual([]);
    });

    test('returns registered profiles', () => {
      const profile = createProfile();
      registry.registerProfile(profile);

      const profiles = registry.getProfiles();
      expect(profiles).toHaveLength(1);
      expect(profiles[0]!.id).toBe('profile-1');
    });
  });

  describe('gateway status polling', () => {
    let pollingRegistry: OpenShellRegistry;

    beforeEach(() => {
      vi.useFakeTimers();
      pollingRegistry = new OpenShellRegistry(apiSender, properties);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test('fires onDidUpdateGateway when gateway status changes', () => {
      const listener = vi.fn();
      pollingRegistry.onDidUpdateGateway(listener);

      let currentStatus: ProviderConnectionStatus = 'started';
      const gateway = createGateway({ status: () => currentStatus });
      pollingRegistry.registerGateway(gateway);
      vi.mocked(apiSender.send).mockClear();

      currentStatus = 'stopped';
      vi.advanceTimersByTime(5000);

      expect(listener).toHaveBeenCalledWith(gateway);
      expect(apiSender.send).toHaveBeenCalledWith('openshell-registry:gateway-update');
    });

    test('does not fire event when status stays the same', () => {
      const listener = vi.fn();
      pollingRegistry.onDidUpdateGateway(listener);

      const gateway = createGateway({ status: () => 'started' });
      pollingRegistry.registerGateway(gateway);

      vi.advanceTimersByTime(5000);

      expect(listener).not.toHaveBeenCalled();
    });

    test('dispose stops polling', () => {
      const listener = vi.fn();
      pollingRegistry.onDidUpdateGateway(listener);

      let currentStatus: ProviderConnectionStatus = 'started';
      const gateway = createGateway({ status: () => currentStatus });
      pollingRegistry.registerGateway(gateway);
      vi.mocked(apiSender.send).mockClear();

      pollingRegistry.dispose();

      currentStatus = 'stopped';
      vi.advanceTimersByTime(5000);

      expect(listener).not.toHaveBeenCalled();
      expect(apiSender.send).not.toHaveBeenCalled();
    });

    test('does not poll disposed gateways', () => {
      const listener = vi.fn();
      pollingRegistry.onDidUpdateGateway(listener);

      let currentStatus: ProviderConnectionStatus = 'started';
      const gateway = createGateway({ status: () => currentStatus });
      const disposable = pollingRegistry.registerGateway(gateway);

      disposable.dispose();
      vi.mocked(apiSender.send).mockClear();

      currentStatus = 'stopped';
      vi.advanceTimersByTime(5000);

      expect(listener).not.toHaveBeenCalled();
      expect(apiSender.send).not.toHaveBeenCalled();
    });
  });
});
