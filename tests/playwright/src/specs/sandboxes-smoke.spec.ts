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

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, workerTest as test } from '/@/fixtures/electron-app';
import {
  CODING_AGENTS,
  FILE_ACCESS_LEVEL,
  FILE_ACCESS_LEVELS,
  MCP_SERVERS,
  WIZARD_STEP,
  WIZARD_STEPS,
} from '/@/model/core/types';
import {
  type AgentModelSetup,
  agentModelSetupSkipMessage,
  AgentSandboxCreatePage,
  resolveAgentModelConnection,
} from '/@/model/pages/agent-sandbox-create-page';
import { waitForNavigationReady } from '/@/utils/app-ready';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_SKILL = {
  file: resolve(__dirname, '../../../../.agents/skills/playwright-testing/SKILL.md'),
  name: 'playwright-testing',
};

test.skip(
  !!process.env.GITHUB_ACTIONS && process.platform !== 'linux' && !process.env.PODMAN_ENABLED,
  'Sandboxes smoke requires an OpenShell gateway with the Podman driver, which is not available on macOS/Windows GitHub Actions runners',
);

const completeAgentModelStep: AgentModelSetup = async (createPage: AgentSandboxCreatePage): Promise<void> => {
  const connection = resolveAgentModelConnection();
  test.skip(!connection, agentModelSetupSkipMessage());
  await createPage.completeAvailableAgentModelStep(connection!);
};

test.afterEach(async ({ page }) => {
  await new AgentSandboxCreatePage(page).closeIfOpen();
});

test.describe('Sandboxes page - initial state', { tag: '@smoke' }, () => {
  test.beforeEach(async ({ page, navigationBar }) => {
    await waitForNavigationReady(page);
    await navigationBar.navigateToSandboxesPage();
  });

  test('[SBX-INIT-01] Renders with heading, create button, search and empty state', async ({ agentSandboxesPage }) => {
    await expect(agentSandboxesPage.heading).toBeVisible();
    await expect(agentSandboxesPage.createButton).toBeVisible();
    await expect(agentSandboxesPage.createButton).toBeEnabled();
    await expect(agentSandboxesPage.searchInput).toBeVisible();
    await expect(agentSandboxesPage.noSandboxesMessage).toBeVisible();
    await expect(agentSandboxesPage.table).not.toBeVisible();
  });

  test('[SBX-INIT-02] Search shows no-results state and clears filter', async ({ agentSandboxesPage }) => {
    await agentSandboxesPage.search('non-existent-sandbox-xyz');
    await expect(agentSandboxesPage.filteredEmptyMessage).toBeVisible();
    await expect(agentSandboxesPage.clearFilterButton).toBeVisible();

    await agentSandboxesPage.clearFilterButton.click();
    await expect(agentSandboxesPage.filteredEmptyMessage).not.toBeVisible();
    await expect(agentSandboxesPage.searchInput).toHaveValue('');
  });
});

test.describe('Sandboxes page - create wizard', { tag: '@smoke' }, () => {
  const testSandbox = {
    name: 'test-sandbox',
    description: 'A test sandbox',
  };
  let projectFolder: string;

  test.beforeEach(async ({ page, navigationBar }) => {
    projectFolder = await mkdtemp(join(tmpdir(), 'kdn-e2e-'));
    await waitForNavigationReady(page);
    await navigationBar.ensureExtensionsRunning();
    await navigationBar.navigateToSandboxesPage();
  });

  test.afterEach(async () => {
    await rm(projectFolder, { recursive: true, force: true });
  });

  test('[SBX-WIZ-01] Opens with form, stepper and Continue disabled', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await expect(createPage.heading).toBeVisible();
    await expect(createPage.sessionNameInput).toBeVisible();
    await expect(createPage.projectDropdown).toHaveText('No project');
    await expect(createPage.addProjectButton.last()).toBeVisible();
    await expect(createPage.continueButton).toBeDisabled();
    await expect(createPage.cancelButton).toBeEnabled();
    await expect(createPage.backButton).not.toBeVisible();

    await expect(createPage.wizardStepper).toBeVisible();
    for (const step of WIZARD_STEPS) {
      await expect(createPage.getStepButton(step)).toBeVisible();
    }
    await createPage.expectStepActive(WIZARD_STEP.SANDBOX);
  });

  test('[SBX-WIZ-02] Form fields retain filled values', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill(testSandbox.name);
    await createPage.addProject(projectFolder);
    await createPage.fillDescription(testSandbox.description);

    await expect(createPage.sessionNameInput).toHaveValue(testSandbox.name);
    await expect(createPage.projectDropdown).toContainText('kdn-e2e-');
    await expect(createPage.descriptionInput).toHaveValue(testSandbox.description);
  });

  test('[SBX-WIZ-03] Displays all coding agents and allows selection', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill('test');
    await createPage.navigateToStep(WIZARD_STEP.AGENT_MODEL);

    await expect(createPage.agentSelector).toBeVisible();
    for (const agent of CODING_AGENTS) {
      await expect(createPage.getAgentCard(agent)).toBeVisible();
      await createPage.selectAgent(agent);
    }
  });

  test('[SBX-WIZ-04] Shows summary and collapsed Customize section', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill('test');
    await createPage.navigateToStep(WIZARD_STEP.TOOLS_SECRETS, completeAgentModelStep);

    await expect(createPage.toolsSummary).toBeVisible();
    await expect(createPage.customizeExpandable).toBeVisible();
  });

  test('[SBX-WIZ-05] Shows custom path inputs only for Custom Paths access level', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill(testSandbox.name);
    await createPage.navigateToStep(WIZARD_STEP.FILE_SYSTEM, completeAgentModelStep);

    await expect(createPage.fileAccessHeading).toBeVisible();
    for (const level of FILE_ACCESS_LEVELS) {
      await createPage.selectFileAccess(level);

      if (level === FILE_ACCESS_LEVEL.CUSTOM_PATHS) {
        await expect(createPage.firstCustomPathInput).toBeVisible();
        await expect(createPage.addPathButton).toBeVisible();
      } else {
        await expect(createPage.addPathButton).not.toBeVisible();
      }
    }
  });

  test('[SBX-WIZ-06] Replaces Continue with Start Sandbox button on last step', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill(testSandbox.name);
    await createPage.navigateToStep(WIZARD_STEP.NETWORKING, completeAgentModelStep);

    await expect(createPage.submitButton).toBeVisible();
    await expect(createPage.submitButton).toBeEnabled();
    await expect(createPage.continueButton).not.toBeVisible();
    await expect(createPage.backButton).toBeVisible();
  });

  test('[SBX-WIZ-07] Back returns to previous step', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill('test');
    await createPage.navigateToStep(WIZARD_STEP.AGENT_MODEL);
    await createPage.expectStepActive(WIZARD_STEP.AGENT_MODEL);

    await createPage.backToStep(WIZARD_STEP.SANDBOX);
    await expect(createPage.sessionNameInput).toBeVisible();
  });

  test('[SBX-WIZ-08] Cancel exits the wizard', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();
    await createPage.cancel();
    await expect(agentSandboxesPage.heading).toBeVisible();
  });

  test('[SBX-WIZ-09] Use-defaults enables after a project is selected and model is available', async ({
    agentSandboxesPage,
  }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await expect(createPage.continueButton).toBeDisabled();
    await expect(createPage.useDefaultsButton).toBeDisabled();

    await createPage.addProject(projectFolder);

    await expect(createPage.continueButton).toBeEnabled();

    await createPage.continueToStep(WIZARD_STEP.AGENT_MODEL);
    await createPage.completeAgentModelStepIfNeeded(completeAgentModelStep);

    await expect(createPage.continueButton).toBeEnabled();
    await createPage.backToStep(WIZARD_STEP.SANDBOX);
    await expect(createPage.useDefaultsButton).toBeEnabled();
  });

  test('[SBX-WIZ-10] Completes all steps and Start Sandbox is available', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill(testSandbox.name);
    await createPage.addProject(projectFolder);
    await createPage.fillDescription(testSandbox.description);
    await createPage.navigateToStep(WIZARD_STEP.TOOLS_SECRETS, completeAgentModelStep);
    await createPage.continueToStep(WIZARD_STEP.FILE_SYSTEM);

    await createPage.selectFileAccess(FILE_ACCESS_LEVEL.NO_HOST_ACCESS);
    await createPage.continueToStep(WIZARD_STEP.NETWORKING);

    await expect(createPage.submitButton).toBeVisible();
    await expect(createPage.submitButton).toBeEnabled();
  });
});

test.describe('Sandboxes page - create wizard without project', { tag: '@smoke' }, () => {
  test.beforeEach(async ({ page, navigationBar }) => {
    await waitForNavigationReady(page);
    await navigationBar.ensureExtensionsRunning();
    await navigationBar.navigateToSandboxesPage();
  });

  test('[SBX-NOFOLDER-01] Completes full wizard navigation without a project', async ({ agentSandboxesPage }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill('no-folder-sandbox');
    await createPage.navigateToStep(WIZARD_STEP.NETWORKING, completeAgentModelStep);

    await expect(createPage.submitButton).toBeVisible();
    await expect(createPage.submitButton).toBeEnabled();
    await expect(createPage.continueButton).not.toBeVisible();
  });

  test('[SBX-NOFOLDER-02] Use-defaults enables with session name and model but no project', async ({
    agentSandboxesPage,
  }) => {
    const createPage = await agentSandboxesPage.openCreatePage();

    await expect(createPage.useDefaultsButton).toBeDisabled();

    await createPage.sessionNameInput.fill('no-folder-defaults');
    await createPage.continueToStep(WIZARD_STEP.AGENT_MODEL);
    await createPage.completeAgentModelStepIfNeeded(completeAgentModelStep);

    await createPage.backToStep(WIZARD_STEP.SANDBOX);
    await expect(createPage.useDefaultsButton).toBeEnabled();
  });
});

test.describe('Sandboxes page - skills integration', { tag: '@smoke' }, () => {
  test.beforeAll(async ({ page, electronApp, navigationBar, skillsPage }) => {
    await waitForNavigationReady(page);
    const settingsPage = await navigationBar.navigateToSettingsPage();
    await settingsPage.openSkills();
    await skillsPage.importSkill(TEST_SKILL.file, electronApp);
    await skillsPage.ensureRowExists(TEST_SKILL.name);
  });

  test.afterAll(async ({ navigationBar, skillsPage }) => {
    const settingsPage = await navigationBar.navigateToSettingsPage();
    await settingsPage.openSkills();
    await skillsPage.deleteSkillByName(TEST_SKILL.name);
    await skillsPage.ensureRowDoesNotExist(TEST_SKILL.name);
  });

  test.beforeEach(async ({ page }) => {
    await waitForNavigationReady(page);
  });

  test('[SBX-SKILL-01] Imported skill appears in the Customize section', async ({
    navigationBar,
    agentSandboxesPage,
  }) => {
    await navigationBar.navigateToSandboxesPage();
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill('test');
    await createPage.navigateToStep(WIZARD_STEP.TOOLS_SECRETS, completeAgentModelStep);
    await createPage.expandCustomize();

    await expect(createPage.getCardByName(TEST_SKILL.name)).toBeVisible();
  });
});

test.describe('Sandboxes page - MCP integration', { tag: '@smoke' }, () => {
  const githubServer = MCP_SERVERS.github;
  const hasGithubToken = !!process.env[githubServer.envVarName];

  test.skip(!hasGithubToken, `${githubServer.envVarName} environment variable is not set`);

  test.beforeAll(async ({ page, navigationBar, mcpPage }) => {
    await waitForNavigationReady(page);
    const settingsPage = await navigationBar.navigateToSettingsPage();
    await settingsPage.openMcp();
    await mcpPage.createServer(githubServer.serverName, process.env[githubServer.envVarName]!);
  });

  test.afterAll(async ({ navigationBar, mcpPage }) => {
    const settingsPage = await navigationBar.navigateToSettingsPage();
    await settingsPage.openMcp();
    await mcpPage.deleteServer(githubServer.serverName);
  });

  test.beforeEach(async ({ page }) => {
    await waitForNavigationReady(page);
  });

  test('[SBX-MCP-01] Configured server appears in the Customize section', async ({
    navigationBar,
    agentSandboxesPage,
  }) => {
    await navigationBar.navigateToSandboxesPage();
    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill('test');
    await createPage.navigateToStep(WIZARD_STEP.TOOLS_SECRETS, completeAgentModelStep);
    await createPage.expandCustomize();

    await expect(createPage.mcpServersPanel).toBeVisible();
    await expect(createPage.getCardByName(githubServer.serverName)).toBeVisible();
  });
});
