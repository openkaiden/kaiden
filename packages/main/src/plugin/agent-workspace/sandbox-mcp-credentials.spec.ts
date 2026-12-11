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

import { Emitter } from '/@/plugin/events/emitter.js';
import { MCPManager } from '/@/plugin/mcp/mcp-manager.js';
import { MCPOAuthManager } from '/@/plugin/mcp/mcp-oauth-manager.js';
import { MCPRegistry } from '/@/plugin/mcp/mcp-registry.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import type { MCPRemoteServerInfo } from '/@api/mcp/mcp-server-info.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';

import { SandboxMcpCredentials } from './sandbox-mcp-credentials.js';

vi.mock(import('node:fs/promises'));
vi.mock(import('/@/plugin/mcp/mcp-manager.js'));
vi.mock(import('/@/plugin/mcp/mcp-oauth-manager.js'));
vi.mock(import('/@/plugin/mcp/mcp-registry.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-gateway-state-manager.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-sdk-client-manager.js'));

const MCP_URL = 'https://mcp.example.com/mcp';

// the SDK client exposes its services as instance members, which automocking cannot produce
const raw = {
  importProviderProfiles: vi.fn(),
  createProvider: vi.fn(),
  listProviders: vi.fn(),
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
// the gateway state manager exposes its events as instance members, which automocking cannot produce
let gatewaysEmitter: Emitter<readonly GatewayInfo[]>;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(OpenshellSdkClientManager.prototype.getClient).mockResolvedValue({
    raw,
    sandbox,
  } as unknown as OpenShellClient);
  vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mockReturnValue({ dispose: vi.fn() });
  vi.mocked(MCPManager.prototype.listMCPRemoteServers).mockResolvedValue([]);
  raw.importProviderProfiles.mockResolvedValue({ imported: true, diagnostics: [] });
  raw.listProviders.mockResolvedValue({ providers: [] });
  gatewaysEmitter = new Emitter<readonly GatewayInfo[]>();
  credentials = new SandboxMcpCredentials(
    Object.create(OpenshellSdkClientManager.prototype),
    Object.assign(Object.create(OpenshellGatewayStateManager.prototype), {
      onDidUpdateGateways: gatewaysEmitter.event,
    }),
    new OpenshellNetworkPolicy(),
    Object.create(MCPOAuthManager.prototype),
    Object.create(MCPManager.prototype),
    Object.create(MCPRegistry.prototype),
  );
  credentials.init();
});

test('create binds the OAuth token of a server to its host and gives the agent a marker', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  const created = await credentials.create('kaiden', 'my-sandbox', [{ url: MCP_URL }]);

  expect(OpenshellSdkClientManager.prototype.getClient).toHaveBeenCalledWith('kaiden');
  const profile = raw.importProviderProfiles.mock.calls[0]?.[0].profiles[0].profile;
  expect(profile.id).toBe('mcp-my-sandbox-0');
  // has to match what the network policy declares for an allowed host
  const [networkEndpoint] =
    new OpenshellNetworkPolicy().buildPolicyObject({ mode: 'deny', hosts: ['mcp.example.com'] })?.networkPolicies?.[
      'kdn-network'
    ]?.endpoints ?? [];
  assert(networkEndpoint);
  expect(profile.endpoints).toEqual([networkEndpoint]);
  expect(profile.credentials).toEqual([
    expect.objectContaining({
      envVars: ['MCP_TOKEN_0'],
      authStyle: 'bearer',
      headerName: 'authorization',
      stablePlaceholder: true,
      refresh: { strategy: ProviderCredentialRefreshStrategy.EXTERNAL },
    }),
  ]);
  expect(raw.createProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: expect.objectContaining({
        metadata: { name: 'mcp-my-sandbox-0' },
        type: 'mcp-my-sandbox-0',
        credentials: { MCP_TOKEN_0: 'oauth-token' },
      }),
    }),
  );
  const [credential] = created;
  assert(credential);
  expect(credential).toEqual(
    expect.objectContaining({ url: MCP_URL, provider: 'mcp-my-sandbox-0', envVar: 'MCP_TOKEN_0' }),
  );
  // the agent configuration gets the marker, never the token
  expect(credential.marker).not.toContain('oauth-token');
});

test('create prefers the bearer token of the configured header over the OAuth token, like the host does', async () => {
  vi.mocked(MCPManager.prototype.listMCPRemoteServers).mockResolvedValue([remoteServer]);
  vi.mocked(MCPRegistry.prototype.getRemoteAuthorization).mockResolvedValue('Bearer static-token');
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');

  await credentials.create('kaiden', 'my-sandbox', [{ url: MCP_URL }]);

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

  expect(await credentials.create('kaiden', 'my-sandbox', [{ url: MCP_URL }])).toEqual([]);

  expect(raw.createProvider).not.toHaveBeenCalled();
});

test('create removes what it created and fails when a provider cannot be created', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  raw.createProvider.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('gateway down'));
  raw.listProviders.mockResolvedValue({
    providers: [
      { metadata: { name: 'mcp-my-sandbox-0' }, type: 'mcp-my-sandbox-0', config: { 'mcp-sandbox': 'my-sandbox' } },
    ],
  });

  await expect(
    credentials.create('kaiden', 'my-sandbox', [{ url: MCP_URL }, { url: 'https://other.example.com/mcp' }]),
  ).rejects.toThrow('gateway down');

  expect(raw.deleteProvider).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-my-sandbox-0' }));
  // the profile left without provider would refuse the next import of its id
  expect(raw.deleteProviderProfile).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'mcp-my-sandbox-1', allowMissing: true }),
  );
});

test('create fails with the diagnostics when the gateway refuses the profile', async () => {
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('oauth-token');
  raw.importProviderProfiles.mockResolvedValue({ imported: false, diagnostics: [{ message: 'bad profile' }] });

  await expect(credentials.create('kaiden', 'my-sandbox', [{ url: MCP_URL }])).rejects.toThrow('bad profile');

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
    Array.from({ length: 11 }, () => ({ url: MCP_URL })),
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

test('remove deletes only the providers and profiles of the sandbox', async () => {
  raw.listProviders.mockResolvedValue({
    providers: [
      { metadata: { name: 'mcp-my-sandbox-0' }, type: 'mcp-my-sandbox-0', config: { 'mcp-sandbox': 'my-sandbox' } },
      { metadata: { name: 'mcp-other-0' }, type: 'mcp-other-0', config: { 'mcp-sandbox': 'other' } },
      { metadata: { name: 'model-secret' }, type: 'openai', config: {} },
    ],
  });

  await credentials.remove('kaiden', 'my-sandbox');

  expect(raw.deleteProvider).toHaveBeenCalledTimes(1);
  expect(raw.deleteProvider).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-my-sandbox-0' }));
  expect(raw.deleteProviderProfile).toHaveBeenCalledTimes(1);
  expect(raw.deleteProviderProfile).toHaveBeenCalledWith(expect.objectContaining({ id: 'mcp-my-sandbox-0' }));
});

test('remove reads every page of providers', async () => {
  raw.listProviders
    .mockResolvedValueOnce({
      providers: [{ metadata: { name: 'model-secret' }, type: 'openai', config: {} }],
      nextPageToken: 'page-2',
    })
    .mockResolvedValueOnce({
      providers: [
        { metadata: { name: 'mcp-my-sandbox-0' }, type: 'mcp-my-sandbox-0', config: { 'mcp-sandbox': 'my-sandbox' } },
      ],
      nextPageToken: '',
    });

  await credentials.remove('kaiden', 'my-sandbox');

  expect(raw.listProviders).toHaveBeenLastCalledWith(expect.objectContaining({ pageToken: 'page-2' }));
  expect(raw.deleteProvider).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp-my-sandbox-0' }));
});

test('remove does not throw when the gateway fails', async () => {
  raw.listProviders.mockRejectedValue(new Error('gateway down'));

  await expect(credentials.remove('kaiden', 'my-sandbox')).resolves.toBeUndefined();

  expect(raw.deleteProvider).not.toHaveBeenCalled();
});

test('new tokens of a server are pushed to the sandboxes using it, on every gateway', async () => {
  vi.mocked(OpenshellGatewayStateManager.prototype.listGateways).mockReturnValue(gateways);
  vi.mocked(MCPOAuthManager.prototype.getAccessToken).mockResolvedValue('token-2');
  raw.listProviders.mockResolvedValue({
    providers: [
      {
        metadata: { name: 'mcp-my-sandbox-0' },
        type: 'mcp-my-sandbox-0',
        config: { 'mcp-url': MCP_URL },
        credentials: { MCP_TOKEN_0: '' },
      },
      { metadata: { name: 'mcp-my-sandbox-1' }, type: 'mcp-my-sandbox-1', config: { 'mcp-url': 'https://other' } },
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
      { metadata: { name: 'p' }, type: 'p', config: { 'mcp-url': MCP_URL }, credentials: { MCP_TOKEN_0: '' } },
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
      { metadata: { name: 'p' }, type: 'p', config: { 'mcp-url': MCP_URL }, credentials: { MCP_TOKEN_0: '' } },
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
      { metadata: { name: 'p' }, type: 'p', config: { 'mcp-url': MCP_URL }, credentials: { MCP_TOKEN_0: '' } },
      { metadata: { name: 'model-secret' }, type: 'openai', config: {}, credentials: { KEY: 'secret' } },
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

test('dispose stops listening to token and gateway changes', async () => {
  const [subscription] = vi.mocked(MCPOAuthManager.prototype.onDidChangeTokens).mock.results;
  assert(subscription?.type === 'return');

  credentials.dispose();
  gatewaysEmitter.fire(gateways);

  expect(subscription.value.dispose).toHaveBeenCalled();
  await new Promise(resolve => setImmediate(resolve));
  expect(OpenshellSdkClientManager.prototype.getClient).not.toHaveBeenCalled();
});
