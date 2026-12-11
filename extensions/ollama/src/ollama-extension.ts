/**********************************************************************
 * Copyright (C) 2025 Red Hat, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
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

import { networkInterfaces } from 'node:os';

import { type Disposable, env, type ExtensionContext, type Provider, provider } from '@openkaiden/api';
import { createOllama } from 'ollama-ai-provider-v2';

function getContainerReachableHost(): string {
  if (env.isWindows) {
    // WSL2: host.containers.internal doesn't reach Windows loopback.
    // Use the first non-internal IPv4 address: WSL2 NAT has no IPv6 route, and model IDs are split on '::'.
    // Requires OLLAMA_HOST=0.0.0.0 on the Windows side.
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal) {
          return entry.address;
        }
      }
    }
  }
  return 'localhost';
}

export class OllamaExtension {
  #extensionContext: ExtensionContext;
  #currentModels: string[] = [];
  #connectionDisposable: Disposable | undefined;
  #connectionIdCounter = 0;
  #interval: NodeJS.Timeout | undefined;
  #abortController: AbortController | undefined;

  constructor(extensionContext: ExtensionContext) {
    this.#extensionContext = extensionContext;
  }

  async activate(): Promise<void> {
    this.#abortController = new AbortController();

    const ollamaProvider = provider.createProvider({
      name: 'Ollama',
      status: 'unknown',
      id: 'ollama',
      images: {
        icon: {
          dark: './icon_dark.png',
          light: './icon_light.png',
        },
        logo: {
          dark: './icon_dark.png',
          light: './icon_light.png',
        },
      },
      links: [{ title: 'Website', url: 'https://ollama.com' }],
    });
    this.#extensionContext.subscriptions.push(ollamaProvider);

    await this.updateModelsAndStatus(ollamaProvider);
    this.#interval = setInterval(() => {
      this.updateModelsAndStatus(ollamaProvider).catch((error: unknown) => {
        console.error('Error updating Ollama models and status:', error);
      });
    }, 30000);
  }

  protected async updateModelsAndStatus(ollamaProvider: Provider): Promise<void> {
    const signal = this.#abortController?.signal;
    if (signal?.aborted) return;

    let models: Array<{ name: string }> = [];
    let running = true;
    try {
      const res = await fetch('http://localhost:11434/api/tags', { signal });
      if (!res.ok) {
        throw new Error(`HTTP error, status: ${res.status}`);
      }
      const data = await res.json();
      models =
        data !== null && typeof data === 'object' && 'models' in data
          ? Array.isArray(data.models)
            ? data.models
            : []
          : [];
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      running = false;
      models = [];
    }

    if (signal?.aborted) return;

    if (!running) {
      ollamaProvider.updateStatus('stopped');
      if (this.#connectionDisposable) {
        this.#connectionDisposable.dispose();
        this.#connectionDisposable = undefined;
      }
      this.#currentModels = [];
      return;
    }

    ollamaProvider.updateStatus('started');
    const newModelNames = models.map(m => m.name).sort((a, b) => a.localeCompare(b));
    const oldModelNames = this.#currentModels.slice().sort((a, b) => a.localeCompare(b));
    const modelsChanged =
      newModelNames.length !== oldModelNames.length || newModelNames.some((v, i) => v !== oldModelNames[i]);

    if (modelsChanged) {
      if (this.#connectionDisposable) {
        this.#connectionDisposable.dispose();
        this.#connectionDisposable = undefined;
      }
      this.#currentModels = newModelNames;
      if (newModelNames.length > 0) {
        const sdk = createOllama();
        const disposable = ollamaProvider.registerInferenceProviderConnection({
          id: String(this.#connectionIdCounter++),
          name: 'ollama',
          type: 'local',
          llmMetadata: { name: 'ollama' },
          endpoint: `http://${getContainerReachableHost()}:11434/v1`,
          sdk,
          status() {
            return 'started';
          },
          models: models.map(model => ({ label: model.name })),
          credentials() {
            return {};
          },
        });
        this.#connectionDisposable = disposable;
        this.#extensionContext.subscriptions.push(disposable);
      }
    }
  }

  async deactivate(): Promise<void> {
    this.#abortController?.abort();
    this.#abortController = undefined;
    clearInterval(this.#interval);
    if (this.#connectionDisposable) {
      this.#connectionDisposable.dispose();
      this.#connectionDisposable = undefined;
    }
    this.#currentModels = [];
  }
}
