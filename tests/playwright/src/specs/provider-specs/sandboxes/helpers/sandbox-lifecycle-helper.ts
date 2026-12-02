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
 *
 * Shared lifecycle for Coding Agent Sandbox provider E2E tests.
 * See .agents/skills/playwright-testing/sandbox-provider-e2e.md
 ***********************************************************************/

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Expect } from '@playwright/test';

import type { test as providerTest } from '/@/fixtures/provider-fixtures';
import {
  type CodingAgent,
  FILE_ACCESS_LEVEL,
  type FileAccessLevel,
  type NetworkAccessLevel,
  PROVIDERS,
  type ResourceId,
  SANDBOX_STATUS,
  type SandboxCustomMount,
  TIMEOUTS,
  WIZARD_STEP,
} from '/@/model/core/types';
import type { AgentSandboxCreatePage } from '/@/model/pages/agent-sandbox-create-page';
import { waitForNavigationReady } from '/@/utils/app-ready';

export interface SandboxPolicyOptions {
  fileAccess: FileAccessLevel;
  network: NetworkAccessLevel;
  customMounts?: SandboxCustomMount[];
  denyHosts?: string[];
  additionalHosts?: string[];
  summary: string;
}

export interface SandboxLifecycleConfig {
  testIdPrefix: string;
  /** Sandbox matrix scenario ID (e.g. FS-NONE-NET-DEVELOPER) for short step titles. */
  scenarioId?: string;
  sandboxName: string;
  agent: CodingAgent;
  requiredResource?: ResourceId;
  selectModel: (createPage: AgentSandboxCreatePage) => Promise<string | undefined>;
  terminalReadyPatterns: readonly RegExp[];
  prePrompts?: { command: string; expectedResponse: RegExp }[];
  promptTimeout?: number;
  promptTest: {
    prompt: string;
    expectedResponse: RegExp;
  };
  /** When set, configures filesystem/network wizard steps and skips stat-card assertions. */
  sandbox?: SandboxPolicyOptions;
  /** When false, caller owns create/delete (sandbox matrix agent scope). Default true. */
  manageResource?: boolean;
  /** When true, creates the sandbox without a project folder (sourcePath left empty). */
  noProjectFolder?: boolean;
}

const SANDBOX_STEP_TITLES: Record<string, string> = {
  '01': '[01] creation',
  '02': '[02] running status check',
  '03': '[03] terminal navigation',
  '04': '[04] terminal prompt response',
  '05': '[05] removal',
};

function sandboxStepTitle(step: string): string {
  return SANDBOX_STEP_TITLES[step] ?? `[${step}] ${step}`;
}

function lifecycleStepTitle(config: SandboxLifecycleConfig, step: string, legacyTitle: string): string {
  if (config.sandbox && config.scenarioId) {
    return sandboxStepTitle(step);
  }
  return `[${config.testIdPrefix}-${step}] ${legacyTitle}`;
}

export function registerSandboxLifecycleTests(
  test: typeof providerTest,
  expect: Expect,
  config: SandboxLifecycleConfig,
): void {
  const podmanAvailable = !!process.env.PODMAN_ENABLED;
  const hasSandbox = config.sandbox !== undefined;

  test.skip(
    process.platform !== 'linux' && !podmanAvailable,
    'Sandbox tests require Podman (set PODMAN_ENABLED=true on non-Linux)',
  );

  if (config.requiredResource) {
    const envVar = PROVIDERS[config.requiredResource].envVarName;
    test.skip(!process.env[envVar], `${envVar} not set`);
  }

  let workingDir: string | undefined;
  let mountDirs: string[] = [];
  let countsBefore: { activeSessions: number; totalSessions: number; configuredAgents: number };

  const steps = hasSandbox
    ? { terminal: '03', prompt: '04', remove: '05' }
    : { statAfterCreate: '03', terminal: '04', prompt: '05', remove: '06', statAfterRemove: '07' };

  const manageResource = config.manageResource !== false;

  test.beforeAll(async ({ workerNavigationBar }) => {
    await workerNavigationBar.ensureExtensionsRunning();

    if (manageResource && config.requiredResource) {
      const provider = PROVIDERS[config.requiredResource];
      if (!('autoDetected' in provider && provider.autoDetected)) {
        const settingsPage = await workerNavigationBar.navigateToSettingsPage();
        await settingsPage.createResource(config.requiredResource, process.env[provider.envVarName]!);
        await workerNavigationBar.navigateToSandboxesPage();
      }
    }

    if (!config.noProjectFolder) {
      workingDir = mkdtempSync(join(homedir(), '.kdn-e2e-'));
    }

    if (
      hasSandbox &&
      config.sandbox!.fileAccess === FILE_ACCESS_LEVEL.CUSTOM_PATHS &&
      config.sandbox!.customMounts?.length
    ) {
      mountDirs = config.sandbox!.customMounts.map(mount =>
        mount.host === '' ? mkdtempSync(join(homedir(), '.kdn-e2e-mount-')) : '',
      );

      for (const mount of config.sandbox!.customMounts) {
        if (mount.host.startsWith('$SOURCES/')) {
          mkdirSync(join(workingDir!, mount.host.slice('$SOURCES/'.length)), { recursive: true });
        }
      }
    }
  });

  test.afterAll(async ({ workerNavigationBar }) => {
    for (const mountDir of mountDirs) {
      if (mountDir) {
        rmSync(mountDir, { recursive: true, force: true });
      }
    }
    if (workingDir) {
      rmSync(workingDir, { recursive: true, force: true });
    }
    if (manageResource && config.requiredResource) {
      const provider = PROVIDERS[config.requiredResource];
      if (!('autoDetected' in provider && provider.autoDetected)) {
        try {
          const settingsPage = await workerNavigationBar.navigateToSettingsPage();
          await settingsPage.deleteResource(config.requiredResource);
        } catch (error) {
          console.error(`Failed to delete ${config.requiredResource} resource:`, error);
        }
      }
    }
  });

  test.beforeEach(async ({ page }) => {
    await waitForNavigationReady(page);
  });

  const createStepTitle = hasSandbox ? `Creates a sandbox with ${config.sandbox!.summary}` : 'Creates a sandbox';

  test(lifecycleStepTitle(config, '01', createStepTitle), async ({ navigationBar, agentSandboxesPage }) => {
    if (hasSandbox) {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandboxIfPresent(config.sandboxName);
    } else {
      await navigationBar.navigateToSandboxesPage();
      await navigationBar.navigateToSettingsPage();
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandboxIfPresent(config.sandboxName);
      countsBefore = await agentSandboxesPage.getStatCounts();
    }

    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill(config.sandboxName);
    if (!config.noProjectFolder) {
      await createPage.workingDirInput.fill(workingDir!);
    }
    await createPage.continueToStep(WIZARD_STEP.AGENT_MODEL);

    await createPage.selectAgent(config.agent);
    await createPage.waitForModelCatalog();
    await config.selectModel(createPage);

    if (hasSandbox) {
      const customMounts =
        config.sandbox!.fileAccess === FILE_ACCESS_LEVEL.CUSTOM_PATHS && mountDirs.length
          ? config.sandbox!.customMounts!.map((mount, index) =>
              mount.host === '' ? { ...mount, host: mountDirs[index]! } : mount,
            )
          : config.sandbox!.customMounts;

      await createPage.completeSandboxWizardSteps({
        fileAccess: config.sandbox!.fileAccess,
        customMounts,
        network: config.sandbox!.network,
        denyHosts: config.sandbox!.denyHosts,
        additionalHosts: config.sandbox!.additionalHosts,
      });
      await createPage.startSandbox();
      await agentSandboxesPage.expectSandboxCreated(config.sandboxName);
    } else {
      await createPage.continueToStep(WIZARD_STEP.TOOLS_SECRETS);
      await createPage.continueToStep(WIZARD_STEP.FILE_SYSTEM);
      await createPage.continueToStep(WIZARD_STEP.NETWORKING);
      await createPage.startSandbox();
      await expect(agentSandboxesPage.heading).toBeVisible({ timeout: TIMEOUTS.SANDBOX_READY });
    }
  });

  test(
    lifecycleStepTitle(config, '02', 'Sandbox appears with Running status'),
    async ({ navigationBar, agentSandboxesPage }) => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.ensureRowExists(config.sandboxName, TIMEOUTS.SANDBOX_READY);
      await agentSandboxesPage.waitForSandboxStatus(config.sandboxName, SANDBOX_STATUS.RUNNING, TIMEOUTS.SANDBOX_READY);
    },
  );

  if (!hasSandbox) {
    test(`[${config.testIdPrefix}-${steps.statAfterCreate}] Stat cards reflect the new sandbox`, async ({
      navigationBar,
      agentSandboxesPage,
    }) => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.waitForStatCounts({
        totalSessions: countsBefore.totalSessions + 1,
        activeSessions: countsBefore.activeSessions + 1,
      });
      const countsAfter = await agentSandboxesPage.getStatCounts();
      expect(countsAfter.configuredAgents).toBeGreaterThanOrEqual(countsBefore.configuredAgents);
    });
  }

  test(
    lifecycleStepTitle(config, steps.terminal, 'Terminal shows agent is loaded'),
    async ({ navigationBar, agentSandboxesPage }) => {
      await navigationBar.navigateToSandboxesPage();
      const detailsPage = await agentSandboxesPage.openSandboxTerminal(config.sandboxName);
      const terminalPage = detailsPage.getTerminalPage();
      for (const pattern of config.terminalReadyPatterns) {
        await terminalPage.waitForTerminalContent(pattern, TIMEOUTS.MODEL_RESPONSE);
      }
    },
  );

  test(
    lifecycleStepTitle(config, steps.prompt, 'Sends a prompt and receives a response'),
    async ({ navigationBar, agentSandboxesPage }) => {
      const promptTimeout = config.promptTimeout ?? TIMEOUTS.MODEL_RESPONSE;
      await navigationBar.navigateToSandboxesPage();
      const detailsPage = await agentSandboxesPage.openSandboxTerminal(config.sandboxName);
      const terminalPage = detailsPage.getTerminalPage();

      await terminalPage.waitForTerminalContent(config.terminalReadyPatterns[0]!, TIMEOUTS.MODEL_RESPONSE);

      if (config.prePrompts) {
        for (const pre of config.prePrompts) {
          await terminalPage.sendPrompt({
            prompt: pre.command,
            expectedResponse: pre.expectedResponse,
            timeout: TIMEOUTS.STANDARD,
          });
        }
      }

      await terminalPage.sendPrompt({
        prompt: config.promptTest.prompt,
        expectedResponse: config.promptTest.expectedResponse,
        timeout: promptTimeout,
      });
    },
  );

  test(
    lifecycleStepTitle(config, steps.remove, 'Removes the sandbox'),
    async ({ navigationBar, agentSandboxesPage }) => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandbox(config.sandboxName);
      await expect(agentSandboxesPage.noSandboxesMessage.or(agentSandboxesPage.table)).toBeVisible();
    },
  );

  if (!hasSandbox) {
    test(`[${config.testIdPrefix}-${steps.statAfterRemove}] Stat cards reflect sandbox removal`, async ({
      navigationBar,
      agentSandboxesPage,
    }) => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.waitForStatCounts({
        totalSessions: countsBefore.totalSessions,
        activeSessions: countsBefore.activeSessions,
      });
    });
  }
}
