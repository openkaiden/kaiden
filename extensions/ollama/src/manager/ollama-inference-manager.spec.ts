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

import type { NetworkInterfaceInfo } from 'node:os';
import { networkInterfaces } from 'node:os';

import type { Disposable, ExtensionContext, Provider } from '@openkaiden/api';
import { env } from '@openkaiden/api';
import { Container, injectFromBase } from 'inversify';
import { http, HttpResponse, type RequestHandler } from 'msw';
import { setupServer, type SetupServerApi } from 'msw/node';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ExtensionContextSymbol, OllamaProviderSymbol } from '/@/inject/symbol';

import { OllamaInferenceManager } from './ollama-inference-manager';

vi.mock(import('node:os'));
vi.mock(import('@openkaiden/api'));
vi.mock(import('ollama-ai-provider-v2'));

const TAGS_URL = 'http://localhost:11434/api/tags';

@injectFromBase()
class TestOllamaInferenceManager extends OllamaInferenceManager {
  public async updateModelsAndStatus(): Promise<void> {
    return super.updateModelsAndStatus();
  }
}

describe('OllamaInferenceManager', () => {
  const ethernetIPv4: NetworkInterfaceInfo = {
    address: '192.168.1.100',
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal: false,
    cidr: '192.168.1.100/24',
  };
  const ethernetIPv6: NetworkInterfaceInfo = {
    address: '2001:db8::1',
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:11:22:33:44:55',
    internal: false,
    cidr: '2001:db8::1/64',
    scopeid: 0,
  };

  let extensionContext: ExtensionContext;
  let ollamaProvider: Provider;
  let connectionDisposable: Disposable;
  let server: SetupServerApi | undefined = undefined;

  function startServer(...handlers: RequestHandler[]): SetupServerApi {
    server = setupServer(...handlers);
    server.listen({ onUnhandledRequest: 'error' });
    return server;
  }

  async function createManager(): Promise<TestOllamaInferenceManager> {
    const container = new Container();
    container.bind(TestOllamaInferenceManager).toSelf();
    container.bind(ExtensionContextSymbol).toConstantValue(extensionContext);
    container.bind(OllamaProviderSymbol).toConstantValue(ollamaProvider);
    return container.getAsync(TestOllamaInferenceManager);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    // only fake the interval functions so msw internals keep using real timers
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

    connectionDisposable = { dispose: vi.fn() };
    ollamaProvider = {
      updateStatus: vi.fn(),
      registerInferenceProviderConnection: vi.fn().mockReturnValue(connectionDisposable),
      dispose: vi.fn(),
    } as unknown as Provider;
    extensionContext = { subscriptions: [] } as unknown as ExtensionContext;

    vi.mocked(env).isWindows = false;
    vi.mocked(networkInterfaces).mockReturnValue({
      eth0: [ethernetIPv4],
    });
  });

  afterEach(() => {
    server?.close();
  });

  describe('endpoint host', () => {
    test('should use local IP endpoint on Windows', async () => {
      vi.mocked(env).isWindows = true;
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }, { name: 'm2' }] })));
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'http://192.168.1.100:11434/v1' }),
      );
      expect(ollamaProvider.updateStatus).toHaveBeenCalledWith('started');
    });

    test('should skip IPv6 addresses listed before the IPv4 address on Windows', async () => {
      vi.mocked(env).isWindows = true;
      vi.mocked(networkInterfaces).mockReturnValue({
        eth0: [ethernetIPv6, ethernetIPv4],
      });
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }] })));
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'http://192.168.1.100:11434/v1' }),
      );
    });

    test('should fall back to localhost on Windows when only IPv6 addresses exist', async () => {
      vi.mocked(env).isWindows = true;
      vi.mocked(networkInterfaces).mockReturnValue({
        eth0: [ethernetIPv6],
      });
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }] })));
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'http://localhost:11434/v1' }),
      );
    });

    test('should use localhost endpoint on macOS/Linux', async () => {
      vi.mocked(env).isWindows = false;
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }, { name: 'm2' }] })));
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledWith(
        expect.objectContaining({ endpoint: 'http://localhost:11434/v1' }),
      );
      expect(networkInterfaces).not.toHaveBeenCalled();
    });
  });

  describe('status and connection', () => {
    test('should set status to stopped if fetch fails', async () => {
      startServer(
        http.get(TAGS_URL, () => {
          throw new Error('fail');
        }),
      );
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.updateStatus).toHaveBeenCalledWith('stopped');
      expect(ollamaProvider.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('should set status to stopped and dispose the connection when ollama becomes unreachable', async () => {
      const failing = http.get(
        TAGS_URL,
        () => {
          throw new Error('fail');
        },
        { once: true },
      );
      const succeeding = http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }] }), { once: true });
      startServer(succeeding);
      const manager = await createManager();
      await manager.init();
      expect(ollamaProvider.updateStatus).toHaveBeenLastCalledWith('started');

      server?.use(failing);
      await manager.updateModelsAndStatus();

      expect(ollamaProvider.updateStatus).toHaveBeenLastCalledWith('stopped');
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('should set status to stopped on a non-OK HTTP response', async () => {
      startServer(http.get(TAGS_URL, () => new HttpResponse(undefined, { status: 500 })));
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.updateStatus).toHaveBeenCalledWith('stopped');
      expect(ollamaProvider.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('should unregister and register new connection if models change', async () => {
      const models = [{ name: 'm1' }];
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models })));
      const manager = await createManager();
      await manager.init();
      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledTimes(1);

      // Simulate the timer by calling updateModelsAndStatus directly with a different model list
      models.push({ name: 'm2' });
      await manager.updateModelsAndStatus();

      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledTimes(2);
      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: '1', models: [{ label: 'm1' }, { label: 'm2' }] }),
      );
    });

    test('should not register a new connection if the model list is unchanged', async () => {
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }, { name: 'm2' }] })));
      const manager = await createManager();
      await manager.init();

      await manager.updateModelsAndStatus();

      expect(ollamaProvider.registerInferenceProviderConnection).toHaveBeenCalledTimes(1);
      expect(connectionDisposable.dispose).not.toHaveBeenCalled();
    });

    test('should set status to started without registering a connection when there are no models', async () => {
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [] })));
      const manager = await createManager();

      await manager.init();

      expect(ollamaProvider.updateStatus).toHaveBeenCalledWith('started');
      expect(ollamaProvider.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });

    test('should push the connection disposable to the extension subscriptions', async () => {
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }] })));
      const manager = await createManager();

      await manager.init();

      expect(extensionContext.subscriptions).toContain(connectionDisposable);
    });
  });

  describe('polling', () => {
    test('should poll the tags endpoint every 30 seconds', async () => {
      let requestCount = 0;
      startServer(
        http.get(TAGS_URL, () => {
          requestCount++;
          return HttpResponse.json({ models: [{ name: 'm1' }] });
        }),
      );
      const manager = await createManager();
      await manager.init();
      expect(requestCount).toBe(1);

      await vi.advanceTimersByTimeAsync(30000);

      await vi.waitFor(() => expect(requestCount).toBe(2));
    });
  });

  describe('dispose', () => {
    test('should clear the polling interval', async () => {
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }] })));
      const manager = await createManager();
      await manager.init();
      expect(vi.getTimerCount()).toBe(1);

      manager.dispose();

      expect(vi.getTimerCount()).toBe(0);
    });

    test('should dispose the connection', async () => {
      startServer(http.get(TAGS_URL, () => HttpResponse.json({ models: [{ name: 'm1' }] })));
      const manager = await createManager();
      await manager.init();

      manager.dispose();

      expect(connectionDisposable.dispose).toHaveBeenCalledOnce();
    });

    test('should not update the status when disposed while a fetch is in flight', async () => {
      let requested = false;
      let release: () => void = () => {};
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      startServer(
        http.get(TAGS_URL, async () => {
          requested = true;
          await gate;
          return HttpResponse.json({ models: [{ name: 'm1' }] });
        }),
      );
      const manager = await createManager();

      const initPromise = manager.init();
      await vi.waitFor(() => expect(requested).toBe(true));
      manager.dispose();
      release();
      await initPromise;

      expect(ollamaProvider.updateStatus).not.toHaveBeenCalled();
      expect(ollamaProvider.registerInferenceProviderConnection).not.toHaveBeenCalled();
    });
  });
});
