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

import type { ResourceId } from '/@/model/core/types';
import { PROVIDERS, TIMEOUTS } from '/@/model/core/types';
import { ExtensionsPage } from '/@/model/pages/extensions-page';
import { SettingsCodingAgentsPage } from '/@/model/pages/settings-coding-agents-tab-page';
import { SettingsMcpPage } from '/@/model/pages/settings-mcp-tab-page';
import { SettingsModelsPage } from '/@/model/pages/settings-models-tab-page';
import { SettingsSecretVaultPage } from '/@/model/pages/settings-secret-vault-tab-page';
import { SettingsSkillsPage } from '/@/model/pages/settings-skills-tab-page';

import { BasePage } from './base-page';
import { SettingsCliPage } from './settings-cli-tab-page';
import { SettingsPreferencesPage } from './settings-preferences-tab-page';
import { SettingsProxyPage } from './settings-proxy-tab-page';
import { SettingsResourcesPage } from './settings-resources-tab-page';

export class SettingsPage extends BasePage {
  readonly resourcesTab: Locator;
  readonly cliTab: Locator;
  readonly proxyTab: Locator;
  readonly codingAgentsTab: Locator;
  readonly mcpTab: Locator;
  readonly modelsTab: Locator;
  readonly skillsTab: Locator;
  readonly secretVaultTab: Locator;
  readonly extensionsTab: Locator;
  readonly preferencesTab: Locator;
  private readonly tabs: Locator[];

  constructor(page: Page) {
    super(page);
    const sidebar = page.getByRole('navigation', { name: 'PreferencesNavigation' });
    this.resourcesTab = sidebar.getByRole('link', { name: 'Resources' });
    this.cliTab = sidebar.getByRole('link', { name: 'CLI' });
    this.proxyTab = sidebar.getByRole('link', { name: 'Proxy' });
    this.codingAgentsTab = sidebar.getByRole('link', { name: 'Coding agents' });
    this.mcpTab = sidebar.getByRole('link', { name: 'MCP' });
    this.modelsTab = sidebar.getByRole('link', { name: 'Models' });
    this.skillsTab = sidebar.getByRole('link', { name: 'Skills' });
    this.secretVaultTab = sidebar.getByRole('link', { name: 'Secret Vault' });
    // Match on href as well: Preferences > Extensions (config section) shares the same accessible name
    this.extensionsTab = sidebar
      .locator('a[href="/preferences/extensions"]')
      .and(page.getByRole('link', { name: 'Extensions', exact: true }));
    this.preferencesTab = sidebar.getByRole('link', { name: 'Preferences' });
    this.tabs = [
      this.resourcesTab,
      this.cliTab,
      this.proxyTab,
      this.codingAgentsTab,
      this.mcpTab,
      this.modelsTab,
      this.skillsTab,
      this.secretVaultTab,
      this.extensionsTab,
      this.preferencesTab,
    ];
  }

  async isCurrentPage(): Promise<boolean> {
    return this.resourcesTab.isVisible();
  }

  async waitForLoad(): Promise<void> {
    await expect(this.resourcesTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.cliTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.proxyTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.codingAgentsTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.mcpTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.modelsTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.skillsTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.secretVaultTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.extensionsTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await expect(this.preferencesTab).toBeVisible({ timeout: TIMEOUTS.SHORT });
  }

  async openResources(): Promise<SettingsResourcesPage> {
    return this.openTab(this.resourcesTab, SettingsResourcesPage);
  }

  async openCli(): Promise<SettingsCliPage> {
    return this.openTab(this.cliTab, SettingsCliPage);
  }

  async openProxy(): Promise<SettingsProxyPage> {
    return this.openTab(this.proxyTab, SettingsProxyPage);
  }

  async openPreferences(): Promise<SettingsPreferencesPage> {
    return this.openTab(this.preferencesTab, SettingsPreferencesPage);
  }

  async openCodingAgents(): Promise<SettingsCodingAgentsPage> {
    return this.openTab(this.codingAgentsTab, SettingsCodingAgentsPage);
  }

  async openMcp(): Promise<SettingsMcpPage> {
    return this.openTab(this.mcpTab, SettingsMcpPage);
  }

  async openModels(): Promise<SettingsModelsPage> {
    return this.openTab(this.modelsTab, SettingsModelsPage);
  }

  async openSkills(): Promise<SettingsSkillsPage> {
    return this.openTab(this.skillsTab, SettingsSkillsPage);
  }

  async openSecretVault(): Promise<SettingsSecretVaultPage> {
    return this.openTab(this.secretVaultTab, SettingsSecretVaultPage);
  }

  async openExtensions(): Promise<ExtensionsPage> {
    return this.openTab(this.extensionsTab, ExtensionsPage);
  }

  getAllTabs(): Locator[] {
    return this.tabs;
  }

  async createResource(providerId: ResourceId, value: string): Promise<void> {
    const provider = PROVIDERS[providerId];
    const connectionType = 'connectionType' in provider ? provider.connectionType : 'inference';
    const resourcesPage = await this.openResources();

    if ((await resourcesPage.getCreatedConnectionFor(provider.resourceId, connectionType).count()) > 0) {
      console.log(`Resource ${providerId} already exists, skipping...`);
      return;
    }

    switch (providerId) {
      case 'gemini': {
        const createGeminiPage = await resourcesPage.openCreateGeminiPage();
        await createGeminiPage.createAndGoBack(value);
        break;
      }
      case 'openai': {
        const createOpenAIPage = await resourcesPage.openCreateOpenAIPage();
        await createOpenAIPage.createAndGoBack(PROVIDERS.openai.baseURL, value);
        break;
      }
      case 'claude': {
        const createClaudePage = await resourcesPage.openCreateClaudePage();
        await createClaudePage.createAndGoBack(value);
        break;
      }
      case 'mistral': {
        const createMistralPage = await resourcesPage.openCreateMistralPage();
        await createMistralPage.createAndGoBack(value);
        break;
      }
      case 'milvus': {
        const createMilvusPage = await resourcesPage.openCreateMilvusPage();
        await createMilvusPage.createAndGoBack(value);
        break;
      }
      case 'docling': {
        const createDoclingPage = await resourcesPage.openCreateDoclingPage();
        await createDoclingPage.createAndGoBack(value);
        break;
      }
      case 'openshift-ai':
        throw new Error('OpenShift AI resource creation not yet implemented');
      default:
        throw new Error(`Unknown provider: ${providerId}`);
    }

    await resourcesPage.waitForLoad();
    const resource = resourcesPage.getCreatedConnectionFor(provider.resourceId, connectionType);
    await expect(resource).toBeVisible({ timeout: TIMEOUTS.DEFAULT });
  }

  async deleteResource(providerId: ResourceId): Promise<void> {
    const provider = PROVIDERS[providerId];
    const connectionType = 'connectionType' in provider ? provider.connectionType : 'inference';
    const resourcesPage = await this.openResources();

    await resourcesPage.waitForLoad();
    await resourcesPage.deleteCreatedConnectionFor(provider.resourceId, connectionType);
  }
}
