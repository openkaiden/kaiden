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

import { type ElectronApplication, expect, type Locator, type Page } from '@playwright/test';

import { TIMEOUTS } from '/@/model/core/types';
import { withMockedFileDialog } from '/@/utils/app-ready';

import { BasePage } from './base-page';

export class AgentSessionDetailPage extends BasePage {
  readonly flowContainer: Locator;
  readonly followUpTextarea: Locator;
  readonly sendButton: Locator;
  readonly attachButton: Locator;
  readonly staleSandboxBanner: Locator;
  readonly agentMessage: Locator;
  readonly sessionTitle: Locator;

  constructor(page: Page) {
    super(page);
    this.flowContainer = page.getByTestId('acp-session-flow');
    this.sessionTitle = page.getByTestId('acp-session-title');
    this.agentMessage = this.flowContainer.getByTestId('acp-agent-message');
    this.followUpTextarea = page.getByLabel('Follow-up message');
    this.sendButton = page.getByRole('button', { name: 'Send' });
    this.attachButton = page.getByRole('button', { name: 'Attach' });
    this.staleSandboxBanner = page.getByText(/is unavailable\. This session is read-only\./);
  }

  async waitForLoad(): Promise<void> {
    await expect(this.flowContainer).toBeVisible({ timeout: TIMEOUTS.STANDARD });
  }

  /**
   * Sends the first prompt of a new session. Its ACP connection is set up in the background with no UI
   * signal, and until then the app rejects the prompt with "Session ... not initialized"; resend until
   * the prompt is accepted.
   */
  async sendFirstPrompt(text: string, timeout: number = TIMEOUTS.STANDARD): Promise<void> {
    await this.followUpTextarea.fill(text);
    const notInitialized = this.page.getByText(/Session ".*" not initialized/);
    await expect(async () => {
      await expect(this.sendButton).toBeEnabled({ timeout: TIMEOUTS.SHORT });
      await this.sendButton.click();
      await expect(this.flowContainer.getByText(text).last()).toBeVisible({ timeout: TIMEOUTS.SHORT });
    }).toPass({ timeout });
    await expect(notInitialized).toBeHidden();
  }

  async sendFollowUp(text: string): Promise<void> {
    await this.followUpTextarea.fill(text);
    await expect(this.sendButton).toBeEnabled();
    await this.sendButton.click();
  }

  getAttachmentChip(fileName: string): Locator {
    return this.page.getByText(fileName);
  }

  async attachFile(absoluteFilePath: string, electronApp: ElectronApplication): Promise<void> {
    await withMockedFileDialog(electronApp, absoluteFilePath, async () => {
      await this.attachButton.click();
    });
  }

  getFlowText(text: string | RegExp): Locator {
    return this.flowContainer.getByText(text);
  }

  getPendingPermissionCard(): Locator {
    return this.page.getByTestId('acp-pending-permission');
  }

  getPermissionOption(namePattern: RegExp): Locator {
    return this.getPendingPermissionCard().getByRole('button', { name: namePattern });
  }

  async installTurnObserver(): Promise<void> {
    await this.page.evaluate(() => {
      const win = window as unknown as Record<string, unknown>;
      const prev = win.__acpTurnObserver as MutationObserver | undefined;
      if (prev) prev.disconnect();

      win.__acpTurnDone = false;
      let sawStop = false;
      const observer = new MutationObserver(() => {
        // a permission request pauses the turn (Stop gives way to Send); the agent resumes after it
        if (document.querySelector('[data-testid="acp-pending-permission"]')) {
          sawStop = false;
          return;
        }
        const stop = document.querySelector('button[title="Stop"]');
        const send = document.querySelector('button[title="Send"]');
        if (stop) sawStop = true;
        if (sawStop && !stop && send) {
          observer.disconnect();
          win.__acpTurnObserver = undefined;
          win.__acpTurnDone = true;
        }
      });
      win.__acpTurnObserver = observer;
      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  /** Resolves once the observer from installTurnObserver() saw Stop appear and Send come back. */
  async waitForTurnCompletion(timeout: number): Promise<void> {
    await this.page.waitForFunction(() => (window as unknown as Record<string, unknown>).__acpTurnDone === true, null, {
      timeout,
      polling: 250,
    });
  }

  async installStopObserver(): Promise<void> {
    await this.page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__acpStopClicked = false;
      const observer: MutationObserver = new MutationObserver(() => {
        const stop = document.querySelector('button[title="Stop"]') as HTMLButtonElement | null;
        if (stop && !(window as unknown as Record<string, unknown>).__acpStopClicked) {
          (window as unknown as Record<string, unknown>).__acpStopClicked = true;
          stop.click();
          observer.disconnect();
        }
      });
      (window as unknown as Record<string, unknown>).__acpStopObserver = observer;
      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  /** Disconnects the observer from installStopObserver() so it cannot click Stop in a later turn. */
  async removeStopObserver(): Promise<void> {
    await this.page.evaluate(() => {
      const win = window as unknown as Record<string, unknown>;
      (win.__acpStopObserver as MutationObserver | undefined)?.disconnect();
      win.__acpStopObserver = undefined;
    });
  }

  async waitForStopClicked(timeout: number): Promise<void> {
    await this.page.waitForFunction(
      () => (window as unknown as Record<string, unknown>).__acpStopClicked === true,
      null,
      { timeout },
    );
  }
}
