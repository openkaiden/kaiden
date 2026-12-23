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

import { render, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { router, type TinroBreadcrumb } from 'tinro';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import ExtensionDetails from '/@/lib/extensions/ExtensionDetails.svelte';
import ExtensionList from '/@/lib/extensions/ExtensionList.svelte';
import PreferencesPage from '/@/lib/preferences/PreferencesPage.svelte';
import { currentPage } from '/@/stores/breadcrumb';

vi.mock(import('/@/lib/extensions/ExtensionList.svelte'));
vi.mock(import('/@/lib/extensions/ExtensionDetails.svelte'));

describe('PreferencesPage routing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  test('should set breadcrumb to "Experimental Features" when on /experimental', async () => {
    render(PreferencesPage);
    // Navigate to /experimental
    router.goto('/experimental');
    await waitFor(() => {
      const current: TinroBreadcrumb = get(currentPage);
      expect(current?.name).toBe('Experimental Features');
    });
  });

  test.each(['/extensions', '/extensions/'])('should render the extension list on %s', async path => {
    render(PreferencesPage);
    router.goto(path);

    await waitFor(() => {
      expect(ExtensionList).toHaveBeenCalledWith(expect.anything(), { searchTerm: '', screen: 'installed' });
    });
    expect(get(currentPage)?.name).toBe('Extension Catalog');
    expect(ExtensionDetails).not.toHaveBeenCalled();
  });

  test('should pass the catalog search query to the extension list', async () => {
    render(PreferencesPage);
    router.goto('/extensions?screen=catalog&searchTerm=foo%20bar');

    await waitFor(() => {
      expect(ExtensionList).toHaveBeenCalledWith(expect.anything(), { searchTerm: 'foo bar', screen: 'catalog' });
    });
  });

  test('should render the extension details on /extensions/details/:id', async () => {
    render(PreferencesPage);
    router.goto('/extensions/details/my.extension');

    await waitFor(() => {
      expect(ExtensionDetails).toHaveBeenCalledWith(expect.anything(), { extensionId: 'my.extension' });
    });
    expect(get(currentPage)?.name).toBe('Extension Details');
    expect(ExtensionList).not.toHaveBeenCalled();
  });
});
