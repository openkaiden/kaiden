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

import type { ExtensionContext } from '@openkaiden/api';
import { provider } from '@openkaiden/api';
import type { Container } from 'inversify';

import { InversifyBinding } from '/@/inject/inversify-binding';
import { OllamaInferenceManager } from '/@/manager/ollama-inference-manager';

export class OllamaExtension {
  #extensionContext: ExtensionContext;

  #inversifyBinding: InversifyBinding | undefined;
  #container: Container | undefined;
  #ollamaInferenceManager: OllamaInferenceManager | undefined;

  constructor(extensionContext: ExtensionContext) {
    this.#extensionContext = extensionContext;
  }

  async activate(): Promise<void> {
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

    this.#inversifyBinding = new InversifyBinding(ollamaProvider, this.#extensionContext);
    this.#container = await this.#inversifyBinding.initBindings();

    try {
      this.#ollamaInferenceManager = await this.getContainer()?.getAsync(OllamaInferenceManager);
    } catch (e) {
      console.error('Error while creating the Ollama inference manager', e);
      throw e;
    }

    await this.#ollamaInferenceManager?.init();
  }

  protected getContainer(): Container | undefined {
    return this.#container;
  }

  async deactivate(): Promise<void> {
    await this.#inversifyBinding?.dispose();
    this.#ollamaInferenceManager?.dispose();
    this.#ollamaInferenceManager = undefined;
  }
}
