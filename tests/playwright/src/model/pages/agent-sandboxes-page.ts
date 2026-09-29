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

import { expect, type Locator, type Page } from '@playwright/test';

import { TIMEOUTS } from '/@/model/core/types';

import { AgentSandboxCreatePage } from './agent-sandbox-create-page';
import { AgentSandboxDetailsPage } from './agent-sandbox-details-page';
import { BaseTablePage } from './base-table-page';

export class AgentSandboxesPage extends BaseTablePage {
  readonly header: Locator;
  readonly heading: Locator;
  readonly additionalActionsButtonGroup: Locator;
  readonly createButton: Locator;
  readonly noSandboxesMessage: Locator;
  readonly filteredEmptyMessage: Locator;
  readonly clearFilterButton: Locator;
  readonly searchInput: Locator;

  constructor(page: Page) {
    super(page, 'openshell-workspaces');
    this.header = this.page.getByRole('region', { name: 'header' });
    this.heading = this.header.getByRole('heading', { name: 'Agentic Sandboxes' });
    this.additionalActionsButtonGroup = this.header.getByRole('group', { name: 'additionalActions' });
    this.createButton = this.additionalActionsButtonGroup.getByRole('button', { name: 'Create Sandbox' });
    this.noSandboxesMessage = this.content.getByRole('heading', { name: 'No agent sandboxes' });
    this.filteredEmptyMessage = this.content.getByRole('heading', { name: /No sessions matching/ });
    this.clearFilterButton = this.content.getByRole('button', { name: 'Clear filter' });
    this.searchInput = this.page.getByLabel('search Agentic Sandboxes');
  }

  async waitForLoad(): Promise<void> {
    await expect(this.heading).toBeVisible({ timeout: TIMEOUTS.SHORT });
  }

  async expectSandboxCreated(sandboxName: string): Promise<void> {
    await this.waitForLoad();
    const creationError = this.page.getByText(/Error while creating sandbox/i);
    if (await creationError.isVisible()) {
      const detail = (await creationError.textContent()) ?? 'unknown error';
      const okButton = this.page.getByRole('button', { name: 'OK' });
      if (await okButton.isVisible()) {
        await okButton.click();
      }
      throw new Error(`Sandbox creation failed: ${detail}`);
    }
    await this.ensureRowExists(sandboxName, TIMEOUTS.SANDBOX_READY);
  }

  /**
   * Waits for the "Creating sandbox" task in the status bar to end. A sandbox shows Running before Kaiden
   * finishes creating it (uploads, network policy, agent start; see openkaiden/kaiden#3192), so checks of its
   * final configuration must wait for this first. Also waits out tasks unrelated to this sandbox (e.g. a
   * model pull in a different worker), since the status indicator shows any running task.
   */
  async waitForCreationTask(sandboxName: string, timeout: number = TIMEOUTS.SANDBOX_READY): Promise<void> {
    const runningTask = this.page.getByRole('button', { name: 'Toggle Task Manager' }).getByRole('status');
    await expect
      .poll(
        async () => {
          // allTextContents() does not wait: the indicator can disappear at any moment
          const [title = ''] = await runningTask.allTextContents();
          return !title.includes(`Creating sandbox "${sandboxName}"`) && !/tasks running/.test(title);
        },
        { timeout, message: `Creation task for sandbox "${sandboxName}" did not finish` },
      )
      .toBe(true);
  }

  private getStatCardValue(label: 'Active Sessions' | 'Total Sessions' | 'Configured Agents'): Locator {
    return this.content
      .locator('div.flex.flex-col')
      .filter({ has: this.page.getByText(label, { exact: true }) })
      .locator('span')
      .first();
  }

  async getStatCardCount(label: 'Active Sessions' | 'Total Sessions' | 'Configured Agents'): Promise<number> {
    const valueSpan = this.getStatCardValue(label);
    await expect(valueSpan).toBeVisible({ timeout: TIMEOUTS.SHORT });
    const text = await valueSpan.textContent();
    return Number.parseInt(text ?? '0', 10);
  }

  async getStatCounts(): Promise<{ activeSessions: number; totalSessions: number; configuredAgents: number }> {
    await this.waitForLoad();
    const [activeSessions, totalSessions, configuredAgents] = await Promise.all([
      this.getStatCardCount('Active Sessions'),
      this.getStatCardCount('Total Sessions'),
      this.getStatCardCount('Configured Agents'),
    ]);
    return { activeSessions, totalSessions, configuredAgents };
  }

  async waitForStatCounts(
    expected: { totalSessions: number; activeSessions: number; configuredAgents?: number },
    timeout: number = TIMEOUTS.SHORT,
  ): Promise<void> {
    await expect
      .poll(async () => this.getStatCounts(), {
        timeout,
        message: 'Sandbox stat cards did not reach expected counts',
      })
      .toMatchObject({
        totalSessions: expected.totalSessions,
        activeSessions: expected.activeSessions,
        ...(expected.configuredAgents !== undefined ? { configuredAgents: expected.configuredAgents } : {}),
      });
  }

  async openCreatePage(): Promise<AgentSandboxCreatePage> {
    await this.waitForLoad();
    await expect(this.createButton).toBeEnabled();
    await this.createButton.click();
    const createPage = new AgentSandboxCreatePage(this.page);
    await createPage.waitForLoad();
    return createPage;
  }

  async search(term: string): Promise<void> {
    await this.searchInput.fill(term);
  }

  async openSandboxDetails(name: string): Promise<AgentSandboxDetailsPage> {
    const row = await this.getRowLocatorByName(name);
    await row.getByText(name).click();
    const detailsPage = new AgentSandboxDetailsPage(this.page);
    await detailsPage.waitForLoad();
    return detailsPage;
  }

  /** Opens the sandbox terminal tab (replaces the removed list-row terminal button from kdn era). */
  async openSandboxTerminal(name: string): Promise<AgentSandboxDetailsPage> {
    const detailsPage = await this.openSandboxDetails(name);
    const openTerminalButton = detailsPage.header.getByRole('button', { name: 'Open Terminal' });
    await expect(openTerminalButton).toBeVisible();
    await openTerminalButton.click();
    await detailsPage.waitForLoad();
    return detailsPage;
  }

  async removeSandbox(name: string, timeout: number = TIMEOUTS.SANDBOX_READY): Promise<void> {
    const row = await this.getRowLocatorByName(name);
    const removeButton = row.getByRole('button', { name: 'Remove sandbox' });
    await expect(removeButton).toBeVisible();
    await removeButton.click();
    const confirmButton = this.page.getByRole('button', { name: 'Yes' });
    await expect(confirmButton).toBeVisible({ timeout: TIMEOUTS.SHORT });
    await confirmButton.click();
    await this.waitForSandboxRemoved(name, timeout);
  }

  /** Wait until the sandbox row is gone or total session count drops. */
  async waitForSandboxRemoved(name: string, timeout: number = TIMEOUTS.SANDBOX_READY): Promise<void> {
    const totalBefore = await this.getStatCardCount('Total Sessions');
    await expect
      .poll(
        async () => {
          const row = await this.getTableRowByName(name);
          if (!row) {
            return true;
          }
          const totalNow = await this.getStatCardCount('Total Sessions');
          return totalNow < totalBefore;
        },
        { timeout, message: `Sandbox "${name}" was not removed from the list` },
      )
      .toBe(true);
  }

  async removeSandboxIfPresent(name: string): Promise<void> {
    const row = await this.getTableRowByName(name);
    if (!row) {
      return;
    }
    const removeButton = row.getByRole('button', { name: 'Remove sandbox' });
    if (await removeButton.isDisabled()) {
      return;
    }
    await this.removeSandbox(name);
  }

  async waitForSandboxStatus(name: string, status: string, timeout: number = TIMEOUTS.SANDBOX_READY): Promise<void> {
    const displayStatus = status.charAt(0).toUpperCase() + status.slice(1);
    const row = this.table.getByRole('row').filter({ hasText: name });
    const errorDialog = this.page.getByText(/Error while creating sandbox/i);
    await expect
      .poll(
        async () => {
          if (await errorDialog.isVisible()) {
            const detail = (await errorDialog.textContent()) ?? 'unknown error';
            const okButton = this.page.getByRole('button', { name: 'OK' });
            if (await okButton.isVisible()) await okButton.click();
            throw new Error(`Sandbox creation failed: ${detail}`);
          }
          const statusText = await row.getByText(displayStatus, { exact: true }).count();
          return statusText > 0;
        },
        { timeout, message: `Sandbox "${name}" did not reach "${status}" status within ${timeout}ms` },
      )
      .toBeTruthy();
  }
}
