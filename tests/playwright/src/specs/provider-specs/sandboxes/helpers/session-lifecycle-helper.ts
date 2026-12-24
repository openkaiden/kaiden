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
 * Shared lifecycle for ACP agent session E2E tests. See
 * .agents/skills/playwright-testing/scenario-lifecycle-e2e.md
 ***********************************************************************/

import type { test as providerTest } from '/@/fixtures/provider-fixtures';
import { expect } from '/@/fixtures/provider-fixtures';
import { type CodingAgent, type ResourceId, SANDBOX_STATUS, TIMEOUTS, WIZARD_STEP } from '/@/model/core/types';
import type { AgentSandboxCreatePage } from '/@/model/pages/agent-sandbox-create-page';

import {
  createRequiredResource,
  deleteRequiredResource,
  type EngineWorkerFixtures,
  registerScenarioLifecycleTests,
  type ScenarioStep,
  skipUnlessPlatformSupported,
} from './scenario-lifecycle-engine';
import type { SessionCtx } from './session-steps';

export interface SessionSandboxSetup {
  sandboxName: string;
  workingDir: string;
  sandboxLabel: string;
  agent: CodingAgent;
  selectModel: (createPage: AgentSandboxCreatePage) => Promise<string | undefined>;
  requiredResource?: ResourceId;
}

export interface SessionLifecycleConfig {
  describeName: string;
  tags?: string[];
  sandboxSetup: SessionSandboxSetup;
  steps: ScenarioStep<SessionCtx>[];
}

function provisionSessionSandboxStep(setup: SessionSandboxSetup): ScenarioStep<SessionCtx> {
  return {
    id: 'ACP-SETUP-01',
    title: `Provisions a Ready ${setup.sandboxLabel} sandbox for ACP session tests`,
    run: async ({ navigationBar, agentSandboxesPage, agentSessionsPage }): Promise<void> => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandboxIfPresent(setup.sandboxName);

      const createPage = await agentSandboxesPage.openCreatePage();
      await createPage.sessionNameInput.fill(setup.sandboxName);
      await createPage.workingDirInput.fill(setup.workingDir);
      await createPage.continueToStep(WIZARD_STEP.AGENT_MODEL);
      await createPage.selectAgent(setup.agent);
      await createPage.waitForModelCatalog();
      await setup.selectModel(createPage);
      await createPage.continueToStep(WIZARD_STEP.TOOLS_SECRETS);
      await createPage.continueToStep(WIZARD_STEP.FILE_SYSTEM);
      await createPage.continueToStep(WIZARD_STEP.NETWORKING);
      await createPage.startSandbox();

      await agentSandboxesPage.expectSandboxCreated(setup.sandboxName);
      await agentSandboxesPage.waitForSandboxStatus(setup.sandboxName, SANDBOX_STATUS.RUNNING, TIMEOUTS.SANDBOX_READY);
      // Running shows before creation ends (agent config upload and start, openkaiden/kaiden#3192)
      await agentSandboxesPage.waitForCreationTask(setup.sandboxName);

      await navigationBar.navigateToAgentsPage();
      await expect(agentSessionsPage.createButton).toBeEnabled({ timeout: TIMEOUTS.SANDBOX_READY });
    },
  };
}

function cleanupSessionSandboxStep(sandboxName: string): ScenarioStep<SessionCtx> {
  return {
    id: 'ACP-CLEANUP-01',
    title: `Removes the ${sandboxName} sandbox`,
    run: async ({ navigationBar, agentSandboxesPage }): Promise<void> => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandboxIfPresent(sandboxName);
      await expect(agentSandboxesPage.noSandboxesMessage.or(agentSandboxesPage.table)).toBeVisible();
    },
  };
}

export function registerSessionLifecycleTests(test: typeof providerTest, config: SessionLifecycleConfig): void {
  const { sandboxSetup } = config;

  const setup = async (fixtures: EngineWorkerFixtures): Promise<SessionCtx> => {
    await fixtures.workerNavigationBar.ensureExtensionsRunning();

    if (sandboxSetup.requiredResource) {
      await createRequiredResource(fixtures, sandboxSetup.requiredResource);
    }

    return { sandboxName: sandboxSetup.sandboxName, sessionLabel: '' };
  };

  const teardown = async (_ctx: SessionCtx | undefined, fixtures: EngineWorkerFixtures): Promise<void> => {
    if (sandboxSetup.requiredResource) {
      await deleteRequiredResource(fixtures, sandboxSetup.requiredResource);
    }
  };

  const steps = [
    provisionSessionSandboxStep(sandboxSetup),
    ...config.steps,
    cleanupSessionSandboxStep(sandboxSetup.sandboxName),
  ];

  test.describe
    .serial(config.describeName, { tag: config.tags }, () => {
      skipUnlessPlatformSupported(
        test,
        'ACP session tests require Podman (set PODMAN_ENABLED=true on non-Linux)',
        sandboxSetup.requiredResource,
      );
      registerScenarioLifecycleTests(test, { setup, teardown, steps });
    });
}
