/**********************************************************************
 * Copyright (C) 2025 Red Hat, Inc.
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

import type { ExtensionContext, Provider } from '@openkaiden/api';
import { provider } from '@openkaiden/api';
import type { Container } from 'inversify';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { OllamaInferenceManager } from '/@/manager/ollama-inference-manager';
import { OllamaExtension } from '/@/ollama-extension';

vi.mock(import('@openkaiden/api'));
vi.mock(import('/@/manager/ollama-inference-manager'));

class TestOllamaExtension extends OllamaExtension {
  getContainer(): Container | undefined {
    return super.getContainer();
  }
}

describe('OllamaExtension', () => {
  let extensionContext: ExtensionContext;
  let ollamaProvider: Provider;
  let ollamaExtension: TestOllamaExtension;

  beforeEach(() => {
    vi.resetAllMocks();
    ollamaProvider = {} as unknown as Provider;
    vi.mocked(provider.createProvider).mockReturnValue(ollamaProvider);
    extensionContext = { subscriptions: [] } as unknown as ExtensionContext;
    ollamaExtension = new TestOllamaExtension(extensionContext);
  });

  test('activate creates the provider and initializes the manager', async () => {
    await ollamaExtension.activate();

    expect(provider.createProvider).toHaveBeenCalledWith(expect.objectContaining({ id: 'ollama', name: 'Ollama' }));
    expect(extensionContext.subscriptions).toContain(ollamaProvider);
    expect(OllamaInferenceManager.prototype.init).toHaveBeenCalled();
  });

  test('activate handles error during container creation', async () => {
    const faultyGetAsync = vi.fn().mockRejectedValue(new Error('Container creation failed'));
    vi.spyOn(ollamaExtension, 'getContainer').mockReturnValue({
      getAsync: faultyGetAsync,
    } as unknown as Container);

    await expect(ollamaExtension.activate()).rejects.toThrow('Container creation failed');
  });

  test('deactivate disposes the manager', async () => {
    await ollamaExtension.activate();
    await ollamaExtension.deactivate();

    expect(OllamaInferenceManager.prototype.dispose).toHaveBeenCalled();
  });
});
