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

import '@testing-library/jest-dom/vitest';

import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { router } from 'tinro';
import { beforeEach, expect, test, vi } from 'vitest';

import { ragEnvironments } from '/@/kaiden/stores/rag-environments';
import { withConfirmation } from '/@/lib/dialogs/messagebox-utils';

import RAGEnvironmentDetails from './RAGEnvironmentDetails.svelte';

vi.mock(import('/@/lib/dialogs/messagebox-utils'));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(window.deleteRagEnvironment).mockResolvedValue(undefined);
  vi.mocked(withConfirmation).mockImplementation(fn => fn());
  ragEnvironments.set([
    {
      name: 'my docs',
      ragConnection: { name: 'milvus', providerId: 'provider-1' },
      chunkerConnection: { id: 'docling', providerId: 'provider-2' },
      files: [],
    },
  ]);
  router.goto('/preferences/rag-environments/my%20docs/summary');
});

test('should go back to the knowledge databases settings page after deletion', async () => {
  render(RAGEnvironmentDetails, { name: 'my docs' });

  await fireEvent.click(screen.getByRole('button', { name: 'Delete environment' }));

  await waitFor(() => {
    expect(get(router).path).toBe('/preferences/rag-environments');
  });
});
