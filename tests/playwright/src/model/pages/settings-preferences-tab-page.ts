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

import { expect, type Locator, type Page } from '@playwright/test';

import { PreferenceOption } from '/@/model/core/types';

import { BasePage } from './base-page';

export class SettingsPreferencesPage extends BasePage {
  readonly searchField: Locator;
  readonly onboardAgainButton: Locator;

  constructor(page: Page) {
    super(page);
    this.searchField = page.getByLabel('search preferences');
    this.onboardAgainButton = page.getByRole('button', { name: 'Onboard again' });
  }

  async waitForLoad(): Promise<void> {
    await expect(this.searchField).toBeVisible();
  }

  async searchPreferences(searchTerm: string): Promise<void> {
    await expect(this.searchField).toBeVisible();
    await this.searchField.fill(searchTerm);
    await expect(this.searchField).toHaveValue(searchTerm);
  }

  async clearSearch(): Promise<void> {
    await expect(this.searchField).toBeVisible();
    await this.searchField.clear();
    await expect(this.searchField).toHaveValue('');
  }

  getPreferenceLink(option: PreferenceOption): Locator {
    const preferencesNav = this.page.getByRole('navigation', { name: 'PreferencesNavigation' });
    // Restrict to the Preferences submenu: the top-level Settings > Extensions item shares the 'Extensions' name
    return preferencesNav
      .locator('a[href^="/preferences/default/"]')
      .and(this.page.getByRole('link', { name: option }));
  }

  getPreferenceContent(option: PreferenceOption): Locator {
    return this.page.getByText(option, { exact: true }).first();
  }

  async selectPreference(option: PreferenceOption): Promise<void> {
    const preferenceLink = this.getPreferenceLink(option);
    await expect(preferenceLink).toBeVisible();
    await preferenceLink.click();
    await expect(this.getPreferenceContent(option)).toBeVisible();
  }

  async clickOnboardAgain(): Promise<void> {
    await this.selectPreference(PreferenceOption.ONBOARDING);
    await this.onboardAgainButton.click();
  }
}
