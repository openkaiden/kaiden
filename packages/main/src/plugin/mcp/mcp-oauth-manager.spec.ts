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

import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { shell } from 'electron';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

import type { Directories } from '/@/plugin/directories.js';
import {
  SafeStorage,
  SafeStorageRegistry,
  SecretStorageWrapper,
} from '/@/plugin/safe-storage/safe-storage-registry.js';

import { MCPOAuthManager } from './mcp-oauth-manager.js';

vi.mock('electron', () => ({
  shell: {
    openExternal: vi.fn(),
  },
}));
vi.mock(import('/@/plugin/safe-storage/safe-storage-registry.js'));

const MCP_URL = 'https://mcp.example.com/mcp';
const AUTH_URL = 'https://auth.example.com';

class TestMCPOAuthManager extends MCPOAuthManager {
  protected override readonly refreshRequestTimeoutMs = 50;
}

let manager: MCPOAuthManager;
let authorizationEndpoint: string;
// form bodies received by the token endpoint
let tokenRequests: URLSearchParams[];
let registrations: number;
// lifetime in seconds of the next issued token
let expiresIn: number | undefined;
// number of next token requests answered with an error
let failingTokenRequests: number;
// when set, the token endpoint answers once it resolves
let tokenGate: Promise<void> | undefined;

// plays the user and the authorization server: consents and calls the redirect URI back
async function consent(authorizationUrl: string, params: Record<string, string> = { code: 'code-1' }): Promise<number> {
  const url = new URL(authorizationUrl);
  const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
  callback.searchParams.set('state', url.searchParams.get('state') ?? '');
  Object.entries(params).forEach(([key, value]) => callback.searchParams.set(key, value));
  const response = await fetch(callback);
  return response.status;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();

  const stored = new Map<string, string>();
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
  manager = new MCPOAuthManager(new SafeStorageRegistry({} as Directories));

  authorizationEndpoint = `${AUTH_URL}/authorize`;
  tokenRequests = [];
  registrations = 0;
  expiresIn = undefined;
  failingTokenRequests = 0;
  tokenGate = undefined;

  const server = setupServer(
    http.get('https://mcp.example.com/.well-known/oauth-protected-resource/mcp', () =>
      HttpResponse.json({ resource: MCP_URL, authorization_servers: [AUTH_URL] }),
    ),
    http.get(`${AUTH_URL}/.well-known/oauth-authorization-server`, () =>
      HttpResponse.json({
        issuer: AUTH_URL,
        authorization_endpoint: authorizationEndpoint,
        token_endpoint: `${AUTH_URL}/token`,
        registration_endpoint: `${AUTH_URL}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      }),
    ),
    http.post(`${AUTH_URL}/register`, async ({ request }) => {
      registrations++;
      // the registration response echoes the client metadata
      return HttpResponse.json(
        Object.assign({ client_id: `client-${registrations}` }, JSON.parse(await request.text())),
        { status: 201 },
      );
    }),
    http.post(`${AUTH_URL}/token`, async ({ request }) => {
      tokenRequests.push(new URLSearchParams(await request.text()));
      await tokenGate;
      if (failingTokenRequests > 0) {
        failingTokenRequests--;
        return new HttpResponse(undefined, { status: 503 });
      }
      const expires_in = expiresIn;
      // only one short-lived token, so that a test does not refresh in a loop
      expiresIn = undefined;
      return HttpResponse.json({
        access_token: `access-${tokenRequests.length}`,
        token_type: 'Bearer',
        refresh_token: `refresh-${tokenRequests.length}`,
        expires_in,
      });
    }),
    http.all('https://mcp.example.com/*', () => new HttpResponse(undefined, { status: 404 })),
    http.all(`${AUTH_URL}/*`, () => new HttpResponse(undefined, { status: 404 })),
  );
  // only the loopback callback server of the manager is reached for real
  server.listen({
    onUnhandledRequest: (request, print) => {
      if (new URL(request.url).hostname !== '127.0.0.1') {
        print.error();
      }
    },
  });
  onTestFinished(() => server.close());
});

test('signIn registers a client, opens the browser and stores the tokens', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });

  expect(await manager.signIn(MCP_URL)).toBe(true);

  const [tokenRequest] = tokenRequests;
  assert(tokenRequest);
  expect(tokenRequest.get('grant_type')).toBe('authorization_code');
  expect(tokenRequest.get('code')).toBe('code-1');
  expect(tokenRequest.get('client_id')).toBe('client-1');
  expect(tokenRequest.get('code_verifier')).toBeTruthy();
  expect(tokenRequest.get('resource')).toBe(MCP_URL);

  const tokens = await manager.getProvider(MCP_URL).tokens();
  expect(tokens?.access_token).toBe('access-1');
  expect(manager.isSignInRequired(MCP_URL)).toBe(false);
});

test('the authorization request uses PKCE and a loopback redirect URI', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });

  await manager.signIn(MCP_URL);

  const authorizationUrl = new URL(vi.mocked(shell.openExternal).mock.calls[0]?.[0] ?? '');
  expect(authorizationUrl.origin).toBe(AUTH_URL);
  expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorizationUrl.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
});

test('provider given to a transport refreshes the token without opening the browser', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  await manager.signIn(MCP_URL);
  vi.mocked(shell.openExternal).mockClear();

  const result = await auth(manager.getProvider(MCP_URL), { serverUrl: MCP_URL });

  expect(result).toBe('AUTHORIZED');
  expect(tokenRequests[1]?.get('grant_type')).toBe('refresh_token');
  expect(tokenRequests[1]?.get('refresh_token')).toBe('refresh-1');
  expect((await manager.getProvider(MCP_URL).tokens())?.access_token).toBe('access-2');
  expect(shell.openExternal).not.toHaveBeenCalled();
});

test('provider given to a transport flags that sign-in is required instead of registering a client', async () => {
  await expect(auth(manager.getProvider(MCP_URL), { serverUrl: MCP_URL })).rejects.toThrow('sign-in required');

  expect(manager.isSignInRequired(MCP_URL)).toBe(true);
  expect(registrations).toBe(0);
  expect(shell.openExternal).not.toHaveBeenCalled();
});

test('sign-in required flag is cleared once the user signed in', async () => {
  await expect(auth(manager.getProvider(MCP_URL), { serverUrl: MCP_URL })).rejects.toThrow();
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });

  await manager.signIn(MCP_URL);

  expect(manager.isSignInRequired(MCP_URL)).toBe(false);
});

test('callback with a wrong state is refused and does not complete the sign-in', async () => {
  let wrongStateStatus: number | undefined;
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    wrongStateStatus = await consent(url, { code: 'stolen', state: 'wrong' });
    await consent(url, { error: 'access_denied' });
  });

  await expect(manager.signIn(MCP_URL)).rejects.toThrow('authorization failed: access_denied');

  expect(wrongStateStatus).toBe(400);
  expect(tokenRequests).toHaveLength(0);
  expect(await manager.getProvider(MCP_URL).tokens()).toBeUndefined();
});

test('a newer sign-in cancels the previous one and its late callback is refused', async () => {
  let firstAuthorizationUrl = '';
  vi.mocked(shell.openExternal).mockImplementationOnce(async url => {
    // the user leaves the first browser tab open
    firstAuthorizationUrl = url;
  });
  vi.mocked(shell.openExternal).mockImplementationOnce(async url => {
    await consent(url);
  });

  const first = expect(manager.signIn(MCP_URL)).rejects.toThrow('sign-in restarted');
  await vi.waitFor(() => expect(firstAuthorizationUrl).not.toBe(''));
  await manager.signIn(MCP_URL);
  await first;

  await expect(consent(firstAuthorizationUrl)).rejects.toThrow();
  expect(tokenRequests).toHaveLength(1);
  expect(tokenRequests[0]?.get('client_id')).toBe('client-2');
});

test.each([
  ['cancel', (): void => manager.cancel(MCP_URL)],
  ['dispose', (): void => manager.dispose()],
])('%s ends the sign-in without tokens and its late callback is refused', async (_label, stop) => {
  let authorizationUrl = '';
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    authorizationUrl = url;
  });

  const signIn = manager.signIn(MCP_URL);
  await vi.waitFor(() => expect(authorizationUrl).not.toBe(''));
  stop();

  expect(await signIn).toBe(false);
  await expect(consent(authorizationUrl)).rejects.toThrow();
  expect(tokenRequests).toHaveLength(0);
  expect(await manager.getProvider(MCP_URL).tokens()).toBeUndefined();
});

test('authorization URL that is not http(s) is never opened', async () => {
  authorizationEndpoint = 'file:///Applications/Calculator.app';

  await expect(manager.signIn(MCP_URL)).rejects.toThrow();

  expect(shell.openExternal).not.toHaveBeenCalled();
});

test('signOut removes the stored tokens', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  await manager.signIn(MCP_URL);

  await manager.signOut(MCP_URL);

  expect(await manager.getProvider(MCP_URL).tokens()).toBeUndefined();
});

test('getAccessToken returns the stored token and onDidChangeTokens fires when it changes', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  const changed: string[] = [];
  manager.onDidChangeTokens(serverUrl => changed.push(serverUrl));

  expect(await manager.getAccessToken(MCP_URL)).toBeUndefined();
  await manager.signIn(MCP_URL);

  expect(await manager.getAccessToken(MCP_URL)).toBe('access-1');
  expect(changed).toEqual([MCP_URL]);
});

test('tokens are refreshed shortly before they expire', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  // only the timers of the manager are faked: the sign-in still talks to its callback server for real
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);

  // one minute before expiry is not reached yet
  await vi.advanceTimersByTimeAsync(3500 * 1000);
  expect(tokenRequests).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(60 * 1000);
  vi.useRealTimers();

  await vi.waitFor(() => expect(tokenRequests).toHaveLength(2));
  expect(tokenRequests[1]?.get('grant_type')).toBe('refresh_token');
  await vi.waitFor(async () => expect(await manager.getAccessToken(MCP_URL)).toBe('access-2'));
});

test('a token living less than the refresh margin is refreshed at half of its life', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  // only the timers of the manager are faked: the sign-in still talks to its callback server for real
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  expiresIn = 30;
  await manager.signIn(MCP_URL);

  await vi.advanceTimersByTimeAsync(14 * 1000);
  expect(tokenRequests).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();

  await vi.waitFor(() => expect(tokenRequests).toHaveLength(2));
});

test('getAccessToken refreshes a token that is due before returning it', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);

  // as after a restart: the token expired and no timer refreshed it
  vi.setSystemTime(Date.now() + 2 * 3600 * 1000);

  expect(await manager.getAccessToken(MCP_URL)).toBe('access-2');
  expect(tokenRequests[1]?.get('grant_type')).toBe('refresh_token');
});

test('getAccessToken returns no token when the stored one expired and cannot be refreshed', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
  failingTokenRequests = 1;

  expect(await manager.getAccessToken(MCP_URL)).toBeUndefined();
  expect(tokenRequests).toHaveLength(2);
});

test('getAccessToken refreshes a token saved without its expiry date', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  const storage = new SafeStorageRegistry({} as Directories).getCoreStorage();
  const key = `mcp:oauth:${MCP_URL}`;
  // as saved by a version that did not store it
  const { redirectUrl, client, tokens } = JSON.parse((await storage.get(key)) ?? '{}');
  await storage.store(key, JSON.stringify({ redirectUrl, client, tokens }));

  expect(await manager.getAccessToken(MCP_URL)).toBe('access-2');
  expect(tokenRequests[1]?.get('grant_type')).toBe('refresh_token');
});

test('a refresh that gets no answer is given up', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  manager = new TestMCPOAuthManager(new SafeStorageRegistry({} as Directories));
  vi.useFakeTimers({ toFake: ['Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
  const gate = Promise.withResolvers<void>();
  tokenGate = gate.promise;
  onTestFinished(() => gate.resolve());

  expect(await manager.getAccessToken(MCP_URL)).toBeUndefined();
  expect(tokenRequests).toHaveLength(2);
});

test('a scheduled refresh keeps being tried until the server is back', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  // only the timers of the manager are faked: the sign-in still talks to its callback server for real
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  failingTokenRequests = 8;

  // the sign-in, 8 failures, then the one that works
  for (let requests = 2; requests <= 10; requests++) {
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(tokenRequests.length).toBeGreaterThanOrEqual(requests);
    });
  }
  vi.useRealTimers();

  await vi.waitFor(async () => expect(await manager.getAccessToken(MCP_URL)).toBe('access-10'));
});

test('a scheduled refresh that fails is tried again', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  // only the timers of the manager are faked: the sign-in still talks to its callback server for real
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  failingTokenRequests = 1;

  await vi.advanceTimersByTimeAsync(3540 * 1000);
  await vi.waitFor(() => expect(tokenRequests).toHaveLength(2));
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
  await vi.advanceTimersByTimeAsync(30 * 1000);
  vi.useRealTimers();

  await vi.waitFor(() => expect(tokenRequests).toHaveLength(3));
  await vi.waitFor(async () => expect(await manager.getAccessToken(MCP_URL)).toBe('access-3'));
});

test('a refresh ending after a sign-out does not bring the tokens back', async () => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  const changed: string[] = [];
  manager.onDidChangeTokens(serverUrl => changed.push(serverUrl));
  vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
  const gate = Promise.withResolvers<void>();
  tokenGate = gate.promise;

  const pending = manager.getAccessToken(MCP_URL);
  await vi.waitFor(() => expect(tokenRequests).toHaveLength(2));
  await manager.signOut(MCP_URL);
  gate.resolve();

  expect(await pending).toBeUndefined();
  expect(await manager.getAccessToken(MCP_URL)).toBeUndefined();
  expect(changed).toEqual([]);
});

test.each([
  ['signOut', async (): Promise<void> => manager.signOut(MCP_URL)],
  ['dispose', async (): Promise<void> => manager.dispose()],
])('%s cancels the scheduled refresh', async (_label, stop) => {
  vi.mocked(shell.openExternal).mockImplementation(async url => {
    await consent(url);
  });
  // only the timers of the manager are faked: the sign-in still talks to its callback server for real
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  expiresIn = 3600;
  await manager.signIn(MCP_URL);
  expect(vi.getTimerCount()).toBe(1);

  await stop();

  expect(vi.getTimerCount()).toBe(0);
});
