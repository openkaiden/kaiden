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

import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:http';

import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { shell } from 'electron';
import { inject, injectable, preDestroy } from 'inversify';

import { Emitter } from '/@/plugin/events/emitter.js';
import { SafeStorageRegistry } from '/@/plugin/safe-storage/safe-storage-registry.js';
import type { IDisposable } from '/@api/disposable.js';
import product from '/@product.json' with { type: 'json' };

interface StoredGrant {
  // redirect URL the client was registered with
  redirectUrl?: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  // epoch milliseconds, unknown when the server gave no lifetime
  expiresAt?: number;
  // epoch milliseconds from which the tokens are due for a refresh
  refreshAt?: number;
}

interface SignInAttempt {
  redirectUrl: string;
  state: string;
  codeVerifier?: string;
  controller: AbortController;
  signal: AbortSignal;
}

/**
 * OAuth for remote MCP servers (MCP authorization spec), one grant per server URL.
 * Tokens and client registrations stay in the safe storage of the main process.
 */
@injectable()
export class MCPOAuthManager {
  private static readonly STORAGE_PREFIX = 'mcp:oauth:';
  private static readonly SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
  // tokens are refreshed this long before they expire
  private static readonly REFRESH_MARGIN_MS = 60 * 1000;
  private static readonly MAX_TIMEOUT_MS = 2 ** 31 - 1;
  private static readonly REFRESH_RETRY_MS = 30 * 1000;
  private static readonly MAX_REFRESH_RETRY_MS = 15 * 60 * 1000;
  private static readonly LOOPBACK_HOST = '127.0.0.1';
  // abort reason of a sign-in cancelled by the user: it is an outcome, not a failure
  private static readonly SIGN_IN_CANCELLED = new Error('sign-in cancelled');

  /** Limit for each request of a refresh: callers wait for it, and one that hangs would block them. */
  protected readonly refreshRequestTimeoutMs: number = 30 * 1000;

  #attempts = new Map<string, SignInAttempt>();
  #signInRequired = new Set<string>();
  #refreshTimers = new Map<string, NodeJS.Timeout>();

  readonly #onDidChangeTokens = new Emitter<string>();

  constructor(@inject(SafeStorageRegistry) private safeStorageRegistry: SafeStorageRegistry) {}

  @preDestroy()
  dispose(): void {
    for (const serverUrl of this.#attempts.keys()) {
      this.cancel(serverUrl);
    }
    for (const timer of this.#refreshTimers.values()) {
      clearTimeout(timer);
    }
    this.#refreshTimers.clear();
    this.#onDidChangeTokens.dispose();
  }

  /** Calls the listener with the server URL each time new tokens are stored for it. */
  onDidChangeTokens(listener: (serverUrl: string) => void): IDisposable {
    return this.#onDidChangeTokens.event(listener);
  }

  /**
   * Provider to give to a transport: it sends the stored token and refreshes it,
   * but never opens a browser. When the user has to sign in, the request fails
   * and {@link isSignInRequired} returns true.
   */
  getProvider(serverUrl: string): OAuthClientProvider {
    return this.createProvider(serverUrl);
  }

  isSignInRequired(serverUrl: string): boolean {
    return this.#signInRequired.has(serverUrl);
  }

  /**
   * Valid access token of this server, kept fresh while the application runs.
   * A token expired or about to expire is refreshed first: the caller may be unable to (sandboxes).
   * Undefined without a token, or when the stored one expired and could not be refreshed.
   */
  async getAccessToken(serverUrl: string): Promise<string | undefined> {
    let grant = await this.load(serverUrl);
    if (grant.tokens && (grant.refreshAt ?? Infinity) <= Date.now()) {
      try {
        await this.refresh(serverUrl);
      } catch (err: unknown) {
        console.error(`[MCPOAuthManager] failed to refresh the tokens of MCP server ${serverUrl}`, err);
      }
      grant = await this.load(serverUrl);
    }
    this.scheduleRefresh(serverUrl, grant.refreshAt);
    return (grant.expiresAt ?? Infinity) <= Date.now() ? undefined : grant.tokens?.access_token;
  }

  /**
   * Opens the browser for the user to sign in and resolves once tokens are stored.
   * A newer sign-in for the same server cancels the previous one.
   *
   * @returns false when the user cancelled the sign-in with {@link cancel}
   */
  async signIn(serverUrl: string): Promise<boolean> {
    this.#attempts.get(serverUrl)?.controller.abort(new Error('sign-in restarted'));

    const controller = new AbortController();
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, MCPOAuthManager.LOOPBACK_HOST, resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('cannot start the sign-in callback server');
      }
      const attempt: SignInAttempt = {
        redirectUrl: `http://${MCPOAuthManager.LOOPBACK_HOST}:${address.port}/callback`,
        state: randomUUID(),
        controller,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(MCPOAuthManager.SIGN_IN_TIMEOUT_MS)]),
      };
      this.#attempts.set(serverUrl, attempt);

      // listen before the browser opens so that no callback can be missed
      const callback = this.waitForCallback(server, attempt);
      const provider = this.createProvider(serverUrl, attempt);
      if ((await auth(provider, { serverUrl })) === 'REDIRECT') {
        const authorizationCode = await callback;
        if (authorizationCode === MCPOAuthManager.SIGN_IN_CANCELLED) {
          return false;
        }
        if (authorizationCode instanceof Error) {
          throw authorizationCode;
        }
        await auth(provider, { serverUrl, authorizationCode });
      }
      return true;
    } finally {
      if (this.#attempts.get(serverUrl)?.controller === controller) {
        this.#attempts.delete(serverUrl);
      }
      // a callback arriving after this point is refused: it cannot complete a finished or cancelled sign-in
      server.close();
    }
  }

  /** Cancels the sign-in in progress for this server, if any. A callback arriving later is refused. */
  cancel(serverUrl: string): void {
    this.#attempts.get(serverUrl)?.controller.abort(MCPOAuthManager.SIGN_IN_CANCELLED);
  }

  /**
   * Deletes the grant of this server and stops its refreshes. Copies of the access token
   * handed out earlier (sandboxes) are not revoked: they stop working when the token expires.
   */
  async signOut(serverUrl: string): Promise<void> {
    this.#attempts.get(serverUrl)?.controller.abort(new Error('signed out'));
    this.#signInRequired.delete(serverUrl);
    clearTimeout(this.#refreshTimers.get(serverUrl));
    this.#refreshTimers.delete(serverUrl);
    await this.safeStorageRegistry.getCoreStorage().delete(`${MCPOAuthManager.STORAGE_PREFIX}${serverUrl}`);
  }

  /**
   * Resolves with the authorization code, or with the error that ended the attempt.
   * It never rejects, as nobody awaits it when no browser round trip is needed.
   */
  protected waitForCallback(server: Server, attempt: SignInAttempt): Promise<string | Error> {
    return new Promise(resolve => {
      attempt.signal.addEventListener('abort', () => resolve(this.toError(attempt.signal.reason)), { once: true });

      server.on('request', (request, response) => {
        const url = new URL(request.url ?? '/', attempt.redirectUrl);
        // the state check drops callbacks that do not belong to this attempt
        if (url.pathname !== '/callback' || url.searchParams.get('state') !== attempt.state) {
          response.writeHead(400).end();
          return;
        }
        const code = url.searchParams.get('code');
        if (code) {
          response.end('Sign-in complete. You can close this window.');
          resolve(code);
        } else {
          response.writeHead(400).end('Sign-in failed. You can close this window.');
          resolve(new Error(`authorization failed: ${url.searchParams.get('error') ?? 'no authorization code'}`));
        }
      });
    });
  }

  /**
   * Refreshes the tokens once they are due, so that holders of a copy
   * (sandboxes) never keep an expired one while the application runs.
   * Tokens already due are left to the next request, which refreshes them.
   */
  protected scheduleRefresh(serverUrl: string, refreshAt: number | undefined): void {
    const delay = (refreshAt ?? 0) - Date.now();
    if (delay <= 0 || this.#refreshTimers.has(serverUrl)) {
      return;
    }
    this.armRefresh(serverUrl, delay, 0);
  }

  protected armRefresh(serverUrl: string, delay: number, attempt: number): void {
    const timer = setTimeout(
      () => {
        this.#refreshTimers.delete(serverUrl);
        this.refreshOnSchedule(serverUrl, attempt).catch((err: unknown) => {
          console.error(`[MCPOAuthManager] failed to refresh the tokens of MCP server ${serverUrl}`, err);
        });
      },
      Math.min(delay, MCPOAuthManager.MAX_TIMEOUT_MS),
    );
    this.#refreshTimers.set(serverUrl, timer);
  }

  protected async refreshOnSchedule(serverUrl: string, attempt: number): Promise<void> {
    try {
      await this.refresh(serverUrl);
    } catch (err: unknown) {
      console.error(`[MCPOAuthManager] failed to refresh the tokens of MCP server ${serverUrl}`, err);
    }
    // a transient failure (network not back after a sleep) must not end the refreshes. It does not
    // always throw: tokens that are still due and can be refreshed tell that the refresh did not happen.
    // It ends by itself when the server refuses the grant, as the tokens are then deleted
    const grant = await this.load(serverUrl);
    if (
      grant.tokens?.refresh_token &&
      (grant.refreshAt ?? Infinity) <= Date.now() &&
      !this.#refreshTimers.has(serverUrl)
    ) {
      const delay = Math.min(MCPOAuthManager.REFRESH_RETRY_MS * 2 ** attempt, MCPOAuthManager.MAX_REFRESH_RETRY_MS);
      this.armRefresh(serverUrl, delay, attempt + 1);
    }
  }

  /** With a stored refresh token this refreshes, otherwise it flags the server as needing a sign-in. */
  protected async refresh(serverUrl: string): Promise<void> {
    await auth(this.createProvider(serverUrl), {
      serverUrl,
      fetchFn: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(this.refreshRequestTimeoutMs) }),
    });
  }

  protected toError(reason: unknown): Error {
    return reason instanceof Error ? reason : new Error(String(reason));
  }

  protected createProvider(serverUrl: string, attempt?: SignInAttempt): OAuthClientProvider {
    // without an attempt the redirect URL only builds an authorization URL that is never opened
    const redirectUrl = attempt?.redirectUrl ?? `http://${MCPOAuthManager.LOOPBACK_HOST}/callback`;
    return {
      redirectUrl,
      clientMetadata: {
        client_name: product.name,
        redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      state: (): string => attempt?.state ?? '',
      clientInformation: async (): Promise<OAuthClientInformationMixed | undefined> => {
        const grant = await this.load(serverUrl);
        if (attempt) {
          return grant.redirectUrl === attempt.redirectUrl ? grant.client : undefined;
        }
        if (!grant.client) {
          this.#signInRequired.add(serverUrl);
          throw new Error(`sign-in required for MCP server ${serverUrl}`);
        }
        return grant.client;
      },
      saveClientInformation: async (client): Promise<void> => {
        const grant = await this.load(serverUrl);
        await this.save(serverUrl, {
          redirectUrl: attempt?.redirectUrl ?? grant.redirectUrl,
          client,
          // tokens issued to another client are useless
          tokens: grant.client?.client_id === client.client_id ? grant.tokens : undefined,
        });
      },
      tokens: async (): Promise<OAuthTokens | undefined> => {
        const grant = await this.load(serverUrl);
        this.scheduleRefresh(serverUrl, grant.refreshAt);
        return grant.tokens;
      },
      saveTokens: async (tokens): Promise<void> => {
        const grant = await this.load(serverUrl);
        // a refresh ending after a sign-out must not bring the deleted grant back
        if (!attempt && !grant.client) {
          return;
        }
        const now = Date.now();
        const lifetime = tokens.expires_in ? tokens.expires_in * 1000 : undefined;
        const expiresAt = lifetime ? now + lifetime : undefined;
        // a margin before the expiry, but never before half of the lifetime: a short-lived token
        // would be due as soon as it is issued
        const refreshAt = lifetime
          ? now + Math.max(lifetime - MCPOAuthManager.REFRESH_MARGIN_MS, lifetime / 2)
          : undefined;
        await this.save(serverUrl, { ...grant, tokens, expiresAt, refreshAt });
        this.#signInRequired.delete(serverUrl);
        clearTimeout(this.#refreshTimers.get(serverUrl));
        this.#refreshTimers.delete(serverUrl);
        this.scheduleRefresh(serverUrl, refreshAt);
        this.#onDidChangeTokens.fire(serverUrl);
      },
      redirectToAuthorization: async (authorizationUrl): Promise<void> => {
        if (!attempt) {
          this.#signInRequired.add(serverUrl);
          return;
        }
        // the URL comes from the remote server metadata: never hand another scheme to the OS
        if (authorizationUrl.protocol !== 'https:' && authorizationUrl.protocol !== 'http:') {
          throw new Error(`refusing to open authorization URL with protocol ${authorizationUrl.protocol}`);
        }
        await shell.openExternal(authorizationUrl.toString());
      },
      saveCodeVerifier: (codeVerifier): void => {
        if (attempt) {
          attempt.codeVerifier = codeVerifier;
        }
      },
      codeVerifier: (): string => {
        if (!attempt?.codeVerifier) {
          throw new Error(`no sign-in in progress for MCP server ${serverUrl}`);
        }
        return attempt.codeVerifier;
      },
      invalidateCredentials: async (scope): Promise<void> => {
        const grant = await this.load(serverUrl);
        if (scope === 'all') {
          await this.save(serverUrl, {});
        } else if (scope === 'client') {
          await this.save(serverUrl, { ...grant, client: undefined });
        } else if (scope === 'tokens') {
          await this.save(serverUrl, { ...grant, tokens: undefined });
        }
      },
    };
  }

  protected async load(serverUrl: string): Promise<StoredGrant> {
    const raw = await this.safeStorageRegistry.getCoreStorage().get(`${MCPOAuthManager.STORAGE_PREFIX}${serverUrl}`);
    const grant: StoredGrant = raw ? JSON.parse(raw) : {};
    // saved by a version that did not store the expiry: the tokens may have expired already
    if (grant.tokens?.expires_in && grant.tokens.refresh_token && grant.expiresAt === undefined) {
      grant.refreshAt = 0;
    }
    return grant;
  }

  protected async save(serverUrl: string, grant: StoredGrant): Promise<void> {
    await this.safeStorageRegistry
      .getCoreStorage()
      .store(`${MCPOAuthManager.STORAGE_PREFIX}${serverUrl}`, JSON.stringify(grant));
  }
}
