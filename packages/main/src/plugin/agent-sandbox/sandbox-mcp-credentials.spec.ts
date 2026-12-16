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

import { readFile, writeFile } from 'node:fs/promises';

import type { OpenShellClient } from '@ai-openshell/sdk';
import { ProviderCredentialRefreshStrategy } from '@ai-openshell/sdk/raw';
import { assert, beforeEach, expect, test, vi } from 'vitest';

import type { Directories } from '/@/plugin/directories.js';
import { Emitter } from '/@/plugin/events/emitter.js';
import { MCPManager } from '/@/plugin/mcp/mcp-manager.js';
import { MCPOAuthManager } from '/@/plugin/mcp/mcp-oauth-manager.js';
import { MCPRegistry } from '/@/plugin/mcp/mcp-registry.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import {
  SafeStorage,
  SafeStorageRegistry,
  SecretStorageWrapper,
} from '/@/plugin/safe-storage/safe-storage-registry.js';
import type { MCPRemoteServerInfo } from '/@api/mcp/mcp-server-info.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';

import { SandboxMcpCredentials } from './sandbox-mcp-credentials.js';

vi.mock(import('node:fs/promises'));
vi.mock(import('/@/plugin/mcp/mcp-manager.js'));
vi.mock(import('/@/plugin/mcp/mcp-oauth-manager.js'));
vi.mock(import('/@/plugin/mcp/mcp-registry.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-gateway-state-manager.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-sdk-client-manager.js'));
vi.mock(import('/@/plugin/safe-storage/safe-storage-registry.js'));

const MCP_URL = 'https://mcp.example.com/mcp';
const PROVIDER_NAME = /^my-sandbox-[0-9a-f-]{36}$/;
const MCP_ENDPOINT = { host: 'mcp.example.com', port: 443, ports: [] };

// the SDK client exposes its services as instance members, which automocking cannot produce
const raw = {
  importProviderProfiles: vi.fn(),
  createProvider: vi.fn(),
  listProviders: vi.fn(),
  getProviderProfile: vi.fn(),
  updateProvider: vi.fn(),
  deleteProvider: vi.fn(),
  deleteProviderProfile: vi.fn(),
};
const sandbox = { exec: vi.fn() };

const remoteServer: MCPRemoteServerInfo = {
  id: 'internal:server-1:remote:0',
  name: 'server',
  description: '',
  url: MCP_URL,
  setupType: 'remote',
  infos: { internalProviderId: 'internal', serverId: 'server-1', remoteId: 0 },
  tools: {},
};

const gateways: GatewayInfo[] = ['one', 'two'].map(name => ({
  name,
  endpoint: 'http://127.0.0.1:17670',
  type: 'local',
  canStart: false,
  canStop: false,
  gatewayState: { reachable: true, health: 'healthy', compatible: true },
}));

let credentials: SandboxMcpCredentials;
// content of the safe storage
let stored: Map<string, string>;
// the gateway state manager exposes its events as instance members, which automocking cannot produce
let gatewaysEmitter: Emitter<readonly GatewayInfo[]>;
let pollEmitter: Emitter<readonly GatewayInfo[]>;

beforeEach(() => {
  vi.resetAllMocks();
  console.error = vi.fn();
  // the provider that the update tests find on the gateway was created here
  stored = new Map([['mcp:sandbox-provider:id-p', MCP_URL]]);
  vi.mocked(SecretStorageWrapper.prototype.get).mockImplementation(async key => stored.get(key));
  vi.mocked(SecretStorageWrapper.prototype.store).mockImplementation(async (key, value) => {
    stored.set(key, value);
  });
  vi.mocked(SecretStorageWrapper.prototype.delete).mockImplementation(async key => {
    stored.delete(key);
  });
  vi.mocked(SafeStorageRegistry.prototype.getCoreStorage).mockReturnValue(
    new SecretStorageWrapper(new SafeStorage({}), 'core'),
  );
  vi.mocked(OpenshellSdkClientManager.prototype.getClient).mockResolvedValue({
    raw,
    sandbox,
  } as unknown as OpenShellClient);
  vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mockReturnValue({ dispose: vi.fn() });
  vi.mocked(MCPManager.prototype.listMCPRemoteServers).mockResolvedValue([]);
  raw.importProviderProfiles.mockResolvedValue({ imported: true, diagnostics: [] });
  raw.createProvider.mockResolvedValue({ provider: { metadata: { id: 'id-created' } } });
  raw.getProviderProfile.mockResolvedValue({ profile: { endpoints: [{ ...MCP_ENDPOINT }] } });
  raw.listProviders.mockResolvedValue({ providers: [] });
  gatewaysEmitter = new Emitter<readonly GatewayInfo[]>();
  pollEmitter = new Emitter<readonly GatewayInfo[]>();
  credentials = new SandboxMcpCredentials(
    Object.create(OpenshellSdkClientManager.prototype),
    Object.assign(Object.create(OpenshellGatewayStateManager.prototype), {
      onDidUpdateGateways: gatewaysEmitter.event,
      onDidPoll: pollEmitter.event,
    }),
    new OpenshellNetworkPolicy(),
    Object.create(MCPOAuthManager.prototype),
    Object.create(MCPManager.prototype),
    Object.create(MCPRegistry.prototype),
    new SafeStorageRegistry({} as Directories),
  );
  credentials.init();
});

test('create binds the OAuth token of a server to its host and gives the agent a marker', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  const created = await credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }]);

  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenCalledWith('kaiden');
  const [credential] = created;
  assert(credential);
  // named like the model secret of a sandbox
  expect(credential).toEqual(
    expect.objectContaining({ url: MCP_URL, provider: expect.stringMatching(PROVIDER_NAME), envVar: 'MCP_TOKEN_0' }),
  );
  // has to match what the network policy declares for an allowed host
  const [networkEndpoint] =
    new OpenshellNetworkPolicy().buildPolicyObject({ mode: 'deny', hosts: ['mcp.example.com'] })?.networkPolicies?.[
      'kdn-network'
    ]?.endpoints ?? [];
  assert(networkEndpoint);
  expect(raw.importProviderProfiles).toHaveBeenCalledWith(
    expect.objectContaining({
      profiles: [
        expect.objectContaining({
          profile: expect.objectContaining({
            id: credential.provider,
            endpoints: [networkEndpoint],
            credentials: [
              expect.objectContaining({
                envVars: ['MCP_TOKEN_0'],
                authStyle: 'bearer',
                headerName: 'authorization',
                stablePlaceholder: true,
                refresh: { strategy: ProviderCredentialRefreshStrategy.EXTERNAL },
              }),
            ],
          }),
        }),
      ],
    }),
  );
  expect(raw.createProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: expect.objectContaining({
        metadata: { name: credential.provider },
        type: credential.provider,
        credentials: { MCP_TOKEN_0: 'oauth-token' },
      }),
    }),
  );
  // the agent configuration gets the marker, never the token
  expect(credential.marker).not.toContain('oauth-token');
});

test('create prefers the bearer token of the configured header over the OAuth token, like the host does', async () => {
  vi.mocked(MCPManager.prototype.listMCPRemoteServers).mockResolvedValue([remoteServer]);
  vi.mocked(MCPRegistry.prototype.getRemoteAuthorization).mockResolvedValue('Bearer static-token');
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');

  await credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }]);

  expect(MCPRegistry.prototype.getRemoteAuthorization).toHaveBeenCalledWith('server-1', 0);
  expect(raw.createProvider).toHaveBeenCalledWith(
    expect.objectContaining({ provider: expect.objectContaining({ credentials: { MCP_TOKEN_0: 'static-token' } }) }),
  );
});

test.each([
  ['is unknown to the host', [], undefined, undefined],
  ['has no credentials', [remoteServer], undefined, undefined],
  // the host sends this header instead of the OAuth token
  ['uses another kind of authorization', [remoteServer], 'Basic dXNlcjpwYXNz', 'oauth-token'],
])('create gives no credential to a server that %s', async (_label, hostServers, authorization, oauthToken) => {
  vi.mocked(MCPManager.prototype.listMCPRemoteServers).mockResolvedValue(hostServers);
  vi.mocked(MCPRegistry.prototype.getRemoteAuthorization).mockResolvedValue(authorization);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue(oauthToken);

  expect(await credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }])).toEqual([]);

  expect(raw.createProvider).not.toHaveBeenCalled();
});

test.each([
  'http://localhost:3000/mcp',
  'http://127.0.0.1:3000/mcp',
  'http://[::1]:3000/mcp',
  'https://**/mcp',
  'https://*.example.com/mcp',
  'ftp://mcp.example.com:2121/mcp',
])('create binds no token to %s, which the network policy does not allow either', async url => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');

  expect(await credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url }])).toEqual([]);

  expect(raw.importProviderProfiles).not.toHaveBeenCalled();
  expect(raw.createProvider).not.toHaveBeenCalled();
});

test('create removes what it created and fails when a provider cannot be created', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  raw.createProvider
    .mockResolvedValueOnce({ provider: { metadata: { id: 'id-p' } } })
    .mockRejectedValueOnce(new Error('gateway down'));
  raw.listProviders.mockImplementation(async () => ({
    // the gateway holds the first provider under the name it was created with
    providers: [{ metadata: { id: 'id-p', ...raw.createProvider.mock.calls[0]?.[0].provider.metadata } }],
  }));

  await expect(
    credentials.create('kaiden', 'my-sandbox', [
      { name: 'server', url: MCP_URL },
      { name: 'other', url: 'https://other.example.com/mcp' },
    ]),
  ).rejects.toThrow('gateway down');

  const [first, second] = raw.createProvider.mock.calls.map(([request]) => request.provider.metadata.name);
  expect(raw.deleteProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: first }));
  // the profile left without provider would never be deleted
  expect(raw.deleteProviderProfile).toHaveBeenCalledWith(expect.objectContaining({ id: second, allowMissing: true }));
});

test('create fails with the diagnostics when the gateway refuses the profile', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  raw.importProviderProfiles.mockResolvedValue({ imported: false, diagnostics: [{ message: 'bad profile' }] });

  await expect(credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }])).rejects.toThrow(
    'bad profile',
  );

  expect(raw.createProvider).not.toHaveBeenCalled();
});

test('resolve replaces the markers in the agent configuration with the placeholders of the sandbox', async () => {
  sandbox.exec.mockResolvedValue({ exitCode: 0, stdout: Buffer.from('openshell:resolve:env:s1_MCP_TOKEN_0\n') });
  vi.mocked(readFile).mockResolvedValue('{"Authorization":"Bearer marker-0"}');

  await credentials.resolve(
    'kaiden',
    'my-sandbox',
    [{ url: MCP_URL, provider: 'mcp-my-sandbox-0', envVar: 'MCP_TOKEN_0', marker: 'marker-0' }],
    ['/tmp/config.json'],
  );

  expect(sandbox.exec).toHaveBeenCalledWith('my-sandbox', ['printenv', 'MCP_TOKEN_0'], expect.anything());
  expect(writeFile).toHaveBeenCalledWith(
    '/tmp/config.json',
    '{"Authorization":"Bearer openshell:resolve:env:s1_MCP_TOKEN_0"}',
    'utf-8',
  );
});

test('resolve does not mix up the markers of servers whose index starts with the same digits', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  const created = await credentials.create(
    'kaiden',
    'my-sandbox',
    Array.from({ length: 11 }, () => ({ name: 'server', url: MCP_URL })),
  );
  const [first, tenth] = [created[1], created[10]];
  assert(first && tenth);
  sandbox.exec.mockImplementation(async (_name: string, command: string[]) => ({
    exitCode: 0,
    stdout: Buffer.from(`placeholder:${command[1]}`),
  }));
  vi.mocked(readFile).mockResolvedValue(`${tenth.marker} ${first.marker}`);

  await credentials.resolve('kaiden', 'my-sandbox', [first, tenth], ['/tmp/config.json']);

  expect(writeFile).toHaveBeenCalledWith(
    '/tmp/config.json',
    'placeholder:MCP_TOKEN_10 placeholder:MCP_TOKEN_1',
    'utf-8',
  );
});

test('resolve fails when the sandbox has no placeholder for a credential', async () => {
  sandbox.exec.mockResolvedValue({ exitCode: 1, stdout: Buffer.from('') });

  await expect(
    credentials.resolve(
      'kaiden',
      'my-sandbox',
      [{ url: MCP_URL, provider: 'mcp-my-sandbox-0', envVar: 'MCP_TOKEN_0', marker: 'marker-0' }],
      ['/tmp/config.json'],
    ),
  ).rejects.toThrow('no placeholder for MCP_TOKEN_0');

  expect(writeFile).not.toHaveBeenCalled();
});

test('resolve does nothing without credentials', async () => {
  await credentials.resolve('kaiden', 'my-sandbox', [], ['/tmp/config.json']);

  expect(OpenshellSdkClientManager.prototype.getClient).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
});

test('remove deletes only the given providers and their profiles', async () => {
  stored.set('mcp:sandbox-provider:id-other', MCP_URL);
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'mcp-my-sandbox-0' },
        type: 'mcp-my-sandbox-0',
      },
      { metadata: { id: 'id-other', name: 'mcp-other-0' }, type: 'mcp-other-0' },
      { metadata: { name: 'model-secret' }, type: 'openai' },
    ],
  });

  await credentials.remove('kaiden', ['mcp-my-sandbox-0']);

  expect(raw.deleteProvider).toHaveBeenCalledTimes(1);
  expect(raw.deleteProvider).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-my-sandbox-0' }));
  expect(raw.deleteProviderProfile).toHaveBeenCalledTimes(1);
  expect(raw.deleteProviderProfile).toHaveBeenCalledWith(expect.objectContaining({ id: 'mcp-my-sandbox-0' }));
});

test('remove deletes the profile created with the provider, not the one it names now', async () => {
  raw.listProviders.mockResolvedValue({
    providers: [{ metadata: { id: 'id-p', name: 'mcp-my-sandbox-0' }, type: 'openai' }],
  });

  await credentials.remove('kaiden', ['mcp-my-sandbox-0']);

  expect(raw.deleteProviderProfile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: 'mcp-my-sandbox-0' }),
  );
});

test('remove deletes the other providers when one cannot be deleted', async () => {
  stored.set('mcp:sandbox-provider:id-mcp-my-sandbox-0', MCP_URL);
  stored.set('mcp:sandbox-provider:id-mcp-my-sandbox-1', MCP_URL);
  raw.listProviders.mockResolvedValue({
    providers: ['mcp-my-sandbox-0', 'mcp-my-sandbox-1'].map(name => ({
      metadata: { id: `id-${name}`, name },
      type: name,
    })),
  });
  raw.deleteProvider.mockRejectedValueOnce(new Error('still attached'));

  await credentials.remove('kaiden', ['mcp-my-sandbox-0', 'mcp-my-sandbox-1']);

  expect(raw.deleteProvider).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'mcp-my-sandbox-1' }));
  expect(raw.deleteProviderProfile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: 'mcp-my-sandbox-1' }),
  );
});

test('remove reads every page of providers', async () => {
  raw.listProviders
    .mockResolvedValueOnce({
      providers: [{ metadata: { name: 'model-secret' }, type: 'openai' }],
      nextPageToken: 'page-2',
    })
    .mockResolvedValueOnce({
      providers: [
        {
          metadata: { id: 'id-p', name: 'mcp-my-sandbox-0' },
          type: 'mcp-my-sandbox-0',
        },
      ],
      nextPageToken: '',
    });

  await credentials.remove('kaiden', ['mcp-my-sandbox-0']);

  expect(raw.listProviders).toHaveBeenLastCalledWith(expect.objectContaining({ pageToken: 'page-2' }));
  expect(raw.deleteProvider).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-my-sandbox-0' }));
});

test('remove does not throw when the gateway fails', async () => {
  raw.listProviders.mockRejectedValue(new Error('gateway down'));

  await expect(credentials.remove('kaiden', ['mcp-my-sandbox-0'])).resolves.toBeUndefined();

  expect(raw.deleteProvider).not.toHaveBeenCalled();
});

test('remove does nothing for a sandbox without providers', async () => {
  await credentials.remove('kaiden', []);

  expect(OpenshellSdkClientManager.prototype.getClient).not.toHaveBeenCalled();
});

test('new tokens of a server are pushed to the sandboxes using it, on every gateway', async () => {
  stored.set('mcp:sandbox-provider:id-other', 'https://other.example.com/mcp');
  vi.mocked(OpenshellGatewayStateManager.prototype.listGateways).mockReturnValue(gateways);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'mcp-my-sandbox-0' },
        type: 'mcp-my-sandbox-0',
        credentials: { MCP_TOKEN_0: '' },
      },
      { metadata: { id: 'id-other', name: 'mcp-my-sandbox-1' }, type: 'mcp-my-sandbox-1', credentials: {} },
    ],
  });
  const listener = vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mock.calls[0]?.[0];
  assert(listener);

  listener(MCP_URL);

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(2));
  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenCalledWith('one');
  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenCalledWith('two');
  expect(raw.updateProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: {
        metadata: { name: 'mcp-my-sandbox-0' },
        type: 'mcp-my-sandbox-0',
        credentials: { MCP_TOKEN_0: 'token-2' },
      },
    }),
  );
});

test('a gateway that cannot be updated does not prevent the others from getting the token', async () => {
  vi.mocked(OpenshellGatewayStateManager.prototype.listGateways).mockReturnValue(gateways);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.listProviders.mockRejectedValueOnce(new Error('gateway down')).mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'p' },
        type: 'p',
        credentials: { MCP_TOKEN_0: '' },
      },
    ],
  });
  const listener = vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mock.calls[0]?.[0];
  assert(listener);

  listener(MCP_URL);

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(1));
  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenCalledWith('two');
});

test('a token is written only once the previous update is done, so that the last one obtained stays', async () => {
  vi.mocked(OpenshellGatewayStateManager.prototype.listGateways).mockReturnValue(gateways.slice(0, 1));
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValueOnce('token-2').mockResolvedValueOnce('token-3');
  const page = {
    providers: [
      {
        metadata: { id: 'id-p', name: 'p' },
        type: 'p',
        credentials: { MCP_TOKEN_0: '' },
      },
    ],
  };
  const firstList = Promise.withResolvers<typeof page>();
  raw.listProviders.mockReturnValueOnce(firstList.promise).mockResolvedValue(page);
  const listener = vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mock.calls[0]?.[0];
  assert(listener);

  listener(MCP_URL);
  listener(MCP_URL);
  await vi.waitFor(() => expect(raw.listProviders).toHaveBeenCalledTimes(1));
  // the second update waits for the first one
  await new Promise(resolve => setImmediate(resolve));
  expect(raw.listProviders).toHaveBeenCalledTimes(1);
  firstList.resolve(page);

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(2));
  expect(raw.updateProvider).toHaveBeenLastCalledWith(
    expect.objectContaining({ provider: expect.objectContaining({ credentials: { MCP_TOKEN_0: 'token-3' } }) }),
  );
});

test('a gateway that is not reachable is skipped, and gets the current tokens once it is back', async () => {
  const [one, two] = gateways;
  assert(one && two);
  const down: GatewayInfo = { ...two, gatewayState: { reachable: false, health: 'unknown', compatible: true } };
  vi.mocked(OpenshellGatewayStateManager.prototype.listGateways).mockReturnValue([one, down]);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'p' },
        type: 'p',
        credentials: { MCP_TOKEN_0: '' },
      },
      { metadata: { name: 'model-secret' }, type: 'openai', credentials: { KEY: 'secret' } },
    ],
  });
  const listener = vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mock.calls[0]?.[0];
  assert(listener);
  gatewaysEmitter.fire([one, down]);
  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(1));

  listener(MCP_URL);

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(2));
  expect(OpenshellSdkClientManager.prototype.getClient).not.toHaveBeenCalledWith('two');

  gatewaysEmitter.fire([one, two]);

  // only the gateway that came back, and only its MCP providers
  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(3));
  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenLastCalledWith('two');
  expect(raw.updateProvider).not.toHaveBeenCalledWith(
    expect.objectContaining({ provider: expect.objectContaining({ metadata: { name: 'model-secret' } }) }),
  );
});

test('a gateway whose update failed gets the current tokens at a next poll, then is left alone', async () => {
  const reachable = gateways.slice(0, 1);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'p' },
        type: 'p',
        credentials: { MCP_TOKEN_0: '' },
      },
    ],
  });
  raw.updateProvider.mockRejectedValueOnce(new Error('gateway busy'));
  gatewaysEmitter.fire(reachable);
  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(1));
  await new Promise(resolve => setImmediate(resolve));

  pollEmitter.fire(reachable);

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(2));
  await new Promise(resolve => setImmediate(resolve));
  pollEmitter.fire(reachable);
  await new Promise(resolve => setImmediate(resolve));
  expect(raw.updateProvider).toHaveBeenCalledTimes(2);
});

test('create records the id of the provider, and remove forgets it', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');

  await credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }]);

  expect(stored.get('mcp:sandbox-provider:id-created')).toBe(MCP_URL);

  raw.listProviders.mockResolvedValue({
    providers: [{ metadata: { id: 'id-created', name: 'created' }, type: 'created' }],
  });
  await credentials.remove('kaiden', ['created']);

  expect(stored.has('mcp:sandbox-provider:id-created')).toBe(false);
});

test('create removes the provider and fails when the gateway gives it no id', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  raw.createProvider.mockResolvedValue({});

  await expect(credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }])).rejects.toThrow(
    'gave no id',
  );

  expect(raw.deleteProvider).toHaveBeenCalledWith(
    expect.objectContaining({ name: expect.stringMatching(PROVIDER_NAME) }),
  );
  expect(raw.deleteProviderProfile).toHaveBeenCalledWith(
    expect.objectContaining({ id: expect.stringMatching(PROVIDER_NAME) }),
  );
  expect(stored.size).toBe(1);
});

test('create removes the provider and fails when it cannot be recorded as created here', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  vi.mocked(SecretStorageWrapper.prototype.store).mockRejectedValue(new Error('no keychain'));

  await expect(credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }])).rejects.toThrow(
    'no keychain',
  );

  expect(raw.deleteProvider).toHaveBeenCalledWith(
    expect.objectContaining({ name: expect.stringMatching(PROVIDER_NAME) }),
  );
});

test('create does not delete a provider that already had the name of the refused one', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  raw.createProvider.mockRejectedValue(new Error('already exists'));

  await expect(credentials.create('kaiden', 'my-sandbox', [{ name: 'server', url: MCP_URL }])).rejects.toThrow(
    'already exists',
  );

  expect(raw.deleteProvider).not.toHaveBeenCalled();
});

test.each([
  ['was not created here', 'id-other'],
  ['has no id', ''],
])('remove keeps a given provider when it %s', async (_label, id) => {
  console.warn = vi.fn();
  // what a key built without id would find
  stored.set('mcp:sandbox-provider:', MCP_URL);
  stored.set('mcp:sandbox-provider:undefined', MCP_URL);
  raw.listProviders.mockResolvedValue({
    providers: [{ metadata: { id, name: 'other' }, type: 'other' }],
  });

  await credentials.remove('kaiden', ['other']);

  expect(raw.deleteProvider).not.toHaveBeenCalled();
  expect(raw.deleteProviderProfile).not.toHaveBeenCalled();
  expect(stored.size).toBe(3);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"other"'));
});

test.each([
  ['was not created here', 'id-other'],
  ['has no id', ''],
])('a provider gets no token when it %s', async (_label, id) => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  const provider = { type: 'p', credentials: { MCP_TOKEN_0: '' } };
  raw.listProviders.mockResolvedValue({
    providers: [
      { ...provider, metadata: { id, name: 'other' } },
      { ...provider, metadata: { id: 'id-p', name: 'p' } },
    ],
  });

  gatewaysEmitter.fire(gateways.slice(0, 1));

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalled());
  await new Promise(resolve => setImmediate(resolve));
  expect(raw.updateProvider).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ provider: expect.objectContaining({ metadata: { name: 'p' } }) }),
  );
});

test.each([
  ['another host', [{ ...MCP_ENDPOINT, host: 'evil.example.com' }]],
  ['a wildcard host', [{ ...MCP_ENDPOINT, host: '*.example.com' }]],
  ['another port', [{ ...MCP_ENDPOINT, port: 8443 }]],
  ['several ports', [{ ...MCP_ENDPOINT, ports: [443, 8443] }]],
  ['a second endpoint', [MCP_ENDPOINT, { ...MCP_ENDPOINT, host: 'evil.example.com' }]],
  ['no endpoint', []],
])('a provider created here gets no token when its profile has %s', async (_label, endpoints) => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.getProviderProfile.mockResolvedValue({ profile: { endpoints } });
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'p' },
        type: 'profile-p',
        credentials: { MCP_TOKEN_0: '' },
      },
    ],
  });

  gatewaysEmitter.fire(gateways.slice(0, 1));

  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"p" on gateway one')));
  expect(raw.getProviderProfile).toHaveBeenCalledWith(expect.objectContaining({ id: 'profile-p' }));
  expect(raw.updateProvider).not.toHaveBeenCalled();
});

test('a provider gets the token when the gateway returns the port of its profile as a list', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.getProviderProfile.mockResolvedValue({ profile: { endpoints: [{ ...MCP_ENDPOINT, port: 0, ports: [443] }] } });
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { id: 'id-p', name: 'p' },
        type: 'p',
        credentials: { MCP_TOKEN_0: '' },
      },
    ],
  });

  gatewaysEmitter.fire(gateways.slice(0, 1));

  await vi.waitFor(() => expect(raw.updateProvider).toHaveBeenCalledTimes(1));
});

test('a provider that cannot be updated does not prevent the next one from getting the token', async () => {
  stored.set('mcp:sandbox-provider:id-q', MCP_URL);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.listProviders.mockResolvedValue({
    providers: ['p', 'q'].map(name => ({
      metadata: { id: `id-${name}`, name },
      type: name,
      credentials: { MCP_TOKEN_0: '' },
    })),
  });
  raw.updateProvider.mockRejectedValueOnce(new Error('conflict'));

  gatewaysEmitter.fire(gateways.slice(0, 1));

  await vi.waitFor(() =>
    expect(raw.updateProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: expect.objectContaining({ metadata: { name: 'q' } }) }),
    ),
  );
});

test('every failed update of a gateway is logged', async () => {
  const reachable = gateways.slice(0, 1);
  const [first, second] = [new Error('gateway busy'), new Error('permission denied')];
  raw.listProviders.mockRejectedValueOnce(first).mockRejectedValueOnce(second);

  gatewaysEmitter.fire(reachable);
  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining('gateway one'), first));
  pollEmitter.fire(reachable);

  await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining('gateway one'), second));
});

test('dispose stops listening to token and gateway changes', async () => {
  const [subscription] = vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mock.results;
  assert(subscription?.type === 'return');

  credentials.dispose();
  gatewaysEmitter.fire(gateways);
  pollEmitter.fire(gateways);

  expect(subscription.value.dispose).toHaveBeenCalled();
  await new Promise(resolve => setImmediate(resolve));
  expect(OpenshellSdkClientManager.prototype.getClient).not.toHaveBeenCalled();
});
