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
 * See .agents/skills/playwright-testing/scenario-lifecycle-e2e.md
 ***********************************************************************/

import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import type { Expect } from '@playwright/test';

import type { test as providerTest } from '/@/fixtures/provider-fixtures';
import {
  type CodingAgent,
  FILE_ACCESS_LEVEL,
  type FileAccessLevel,
  NETWORK_ACCESS_LEVEL,
  type NetworkAccessLevel,
  type ResourceId,
  SANDBOX_STATUS,
  type SandboxCustomMount,
  TIMEOUTS,
  WIZARD_STEP,
} from '/@/model/core/types';
import type { AgentSandboxCreatePage } from '/@/model/pages/agent-sandbox-create-page';

import {
  createRequiredResource,
  deleteRequiredResource,
  type EngineWorkerFixtures,
  registerScenarioLifecycleTests,
  type ScenarioStep,
  skipUnlessPlatformSupported,
} from './scenario-lifecycle-engine';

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

interface SandboxCtx {
  workingDir?: string;
  mountDirs: string[];
  /** Host folder of each custom mount: a temp dir for an empty host, `$SOURCES/...` under the project folder. */
  mountHostPaths: string[];
  countsBefore?: { activeSessions: number; totalSessions: number; configuredAgents: number };
}

const SANDBOX_STEP_LABELS: Record<string, string> = {
  '01': 'creation',
  '02': 'running status check',
  '03': 'terminal navigation',
  '04': 'terminal prompt response',
  '05': 'sandbox policy enforced',
  '06': 'removal',
};

/** Allowed by the Developer Preset, blocked by Deny All. */
const PRESET_REGISTRY_HOST = 'registry.npmjs.org';
/** Never allowed by any scenario: must stay blocked. */
const BLOCKED_PROBE_HOST = 'example.com';
const SOURCES_PREFIX = '$SOURCES/';

/** Mirrors the original lifecycleStepTitle/sandboxStepTitle split: sandbox-matrix runs get
 * short numeric IDs with fixed labels; standalone provider suites get testIdPrefix-based IDs. */
function stepIdAndTitle(
  config: SandboxLifecycleConfig,
  step: string,
  legacyTitle: string,
): { id: string; title: string } {
  if (config.sandbox && config.scenarioId) {
    return { id: step, title: SANDBOX_STEP_LABELS[step] ?? step };
  }
  return { id: `${config.testIdPrefix}-${step}`, title: legacyTitle };
}

function buildStep(
  config: SandboxLifecycleConfig,
  step: string,
  legacyTitle: string,
  run: ScenarioStep<SandboxCtx>['run'],
): ScenarioStep<SandboxCtx> {
  return { ...stepIdAndTitle(config, step, legacyTitle), run };
}

export function registerSandboxLifecycleTests(
  test: typeof providerTest,
  expect: Expect,
  config: SandboxLifecycleConfig,
): void {
  const sandbox = config.sandbox;
  const hasSandbox = sandbox !== undefined;

  skipUnlessPlatformSupported(
    test,
    'Sandbox tests require Podman (set PODMAN_ENABLED=true on non-Linux)',
    config.requiredResource,
  );

  const stepNumbers = hasSandbox
    ? { terminal: '03', prompt: '04', remove: '06' }
    : { statAfterCreate: '03', terminal: '04', prompt: '05', remove: '06', statAfterRemove: '07' };

  const manageResource = config.manageResource !== false;

  const setup = async (fixtures: EngineWorkerFixtures): Promise<SandboxCtx> => {
    await fixtures.workerNavigationBar.ensureExtensionsRunning();

    if (manageResource && config.requiredResource) {
      await createRequiredResource(fixtures, config.requiredResource);
    }

    const ctx: SandboxCtx = { mountDirs: [], mountHostPaths: [] };
    if (!config.noProjectFolder) {
      ctx.workingDir = mkdtempSync(join(homedir(), '.kdn-e2e-'));
    }
    const workingDir = ctx.workingDir;

    if (sandbox?.fileAccess === FILE_ACCESS_LEVEL.CUSTOM_PATHS && sandbox.customMounts?.length) {
      const mounts = sandbox.customMounts;
      const mountDirs = mounts.map(mount => (mount.host === '' ? mkdtempSync(join(homedir(), '.kdn-e2e-mount-')) : ''));
      ctx.mountDirs = mountDirs;

      const mountHostPaths = mounts.map((mount, index) => {
        if (mount.host === '') {
          const tempDir = mountDirs[index];
          assert(tempDir, `${config.scenarioId}: no temp dir for custom mount ${index}`);
          return tempDir;
        }
        if (mount.host.startsWith(SOURCES_PREFIX)) {
          assert(workingDir, `${config.scenarioId}: $SOURCES mount ${index} requires a project folder`);
          return join(workingDir, mount.host.slice(SOURCES_PREFIX.length));
        }
        return mount.host;
      });
      ctx.mountHostPaths = mountHostPaths;
      for (const [index, mount] of mounts.entries()) {
        if (mount.host.startsWith(SOURCES_PREFIX)) {
          const hostPath = mountHostPaths[index];
          assert(hostPath, `${config.scenarioId}: no host path for custom mount ${index}`);
          await mkdir(hostPath, { recursive: true });
        }
      }
    }

    return ctx;
  };

  const teardown = async (ctx: SandboxCtx, fixtures: EngineWorkerFixtures): Promise<void> => {
    for (const mountDir of ctx.mountDirs) {
      if (mountDir) {
        rmSync(mountDir, { recursive: true, force: true });
      }
    }
    if (ctx.workingDir) {
      rmSync(ctx.workingDir, { recursive: true, force: true });
    }
    if (manageResource && config.requiredResource) {
      await deleteRequiredResource(fixtures, config.requiredResource);
    }
  };

  const createStepTitle = hasSandbox ? `Creates a sandbox with ${config.sandbox!.summary}` : 'Creates a sandbox';

  const createStep = buildStep(config, '01', createStepTitle, async (fixtures, ctx) => {
    const { navigationBar, agentSandboxesPage } = fixtures;
    if (hasSandbox) {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandboxIfPresent(config.sandboxName);
    } else {
      await navigationBar.navigateToSandboxesPage();
      await navigationBar.navigateToSettingsPage();
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandboxIfPresent(config.sandboxName);
      ctx.countsBefore = await agentSandboxesPage.getStatCounts();
    }

    const createPage = await agentSandboxesPage.openCreatePage();

    await createPage.sessionNameInput.fill(config.sandboxName);
    if (!config.noProjectFolder) {
      await createPage.workingDirInput.fill(ctx.workingDir!);
    }
    await createPage.continueToStep(WIZARD_STEP.AGENT_MODEL);

    await createPage.selectAgent(config.agent);
    await createPage.waitForModelCatalog();
    await config.selectModel(createPage);

    if (hasSandbox) {
      const customMounts =
        config.sandbox!.fileAccess === FILE_ACCESS_LEVEL.CUSTOM_PATHS && ctx.mountDirs.length
          ? config.sandbox!.customMounts!.map((mount, index) =>
              mount.host === '' ? { ...mount, host: ctx.mountDirs[index]! } : mount,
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

  const runningStatusStep = buildStep(
    config,
    '02',
    'Sandbox appears with Running status',
    async ({ navigationBar, agentSandboxesPage }) => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.ensureRowExists(config.sandboxName, TIMEOUTS.SANDBOX_READY);
      await agentSandboxesPage.waitForSandboxStatus(config.sandboxName, SANDBOX_STATUS.RUNNING, TIMEOUTS.SANDBOX_READY);
    },
  );

  const terminalStep = buildStep(
    config,
    stepNumbers.terminal,
    'Terminal shows agent is loaded',
    async ({ navigationBar, agentSandboxesPage }) => {
      await navigationBar.navigateToSandboxesPage();
      const detailsPage = await agentSandboxesPage.openSandboxTerminal(config.sandboxName);
      const terminalPage = detailsPage.getTerminalPage();
      for (const pattern of config.terminalReadyPatterns) {
        await terminalPage.waitForTerminalContent(pattern, TIMEOUTS.MODEL_RESPONSE);
      }
    },
  );

  const promptStep = buildStep(
    config,
    stepNumbers.prompt,
    'Sends a prompt and receives a response',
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

  const policyStep = buildStep(config, '05', 'Sandbox policy is enforced', async (fixtures, ctx) => {
    assert(sandbox, 'policy step requires sandbox options');
    const { navigationBar, agentSandboxesPage } = fixtures;
    await navigationBar.navigateToSandboxesPage();
    // the network policy is applied at the end of creation, after the sandbox already shows Running
    await agentSandboxesPage.waitForCreationTask(config.sandboxName);
    const detailsPage = await agentSandboxesPage.openSandboxDetails(config.sandboxName);
    const shell = await detailsPage.openShellTerminalTab();
    await shell.waitForTerminalContent(/[$#]\s*$/m, TIMEOUTS.STANDARD);

    // whether a host answers from inside the sandbox; curl reports HTTP 000 when the connection is refused
    let probe = 0;
    const reachability = async (host: string): Promise<'reachable' | 'blocked'> => {
      const tag = `HTTP${probe++}`;
      const match = await shell.runShellCommand(
        `curl -s -o /dev/null -m 8 -w '${tag}=%{http_code}\\n' https://${host}`,
        new RegExp(`${tag}=(\\d{3})`),
      );
      const code = Number(match[1]);
      if (code === 0) {
        return 'blocked';
      }
      if (code >= 500) {
        // an OpenShell proxy error (e.g. 502): the tunnel was allowed but the upstream did not answer,
        // which is not proof that the host is reachable
        throw new Error(`probe of ${host} returned proxy error ${match[1]}`);
      }
      return 'reachable';
    };

    const registryExpected = sandbox.network === NETWORK_ACCESS_LEVEL.DEVELOPER_PRESET ? 'reachable' : 'blocked';
    expect(await reachability(PRESET_REGISTRY_HOST), `${PRESET_REGISTRY_HOST} with ${sandbox.network}`).toBe(
      registryExpected,
    );
    expect(await reachability(BLOCKED_PROBE_HOST), `${BLOCKED_PROBE_HOST} (allowed by no scenario)`).toBe('blocked');
    for (const host of [...(sandbox.denyHosts ?? []), ...(sandbox.additionalHosts ?? [])]) {
      expect(await reachability(host), `${host} (allowed by this scenario)`).toBe('reachable');
    }

    if (sandbox.fileAccess !== FILE_ACCESS_LEVEL.CUSTOM_PATHS) {
      return;
    }
    // Windows defaults to the Podman driver: custom paths are uploaded into a sandbox volume,
    // not live host bind mounts (microVM on macOS/Linux). Network probes above stay identical;
    // only host↔sandbox sync requires a live mount.
    const liveHostMounts = process.platform !== 'win32';
    for (const [index, mount] of (sandbox.customMounts ?? []).entries()) {
      const hostPath = ctx.mountHostPaths[index];
      assert(hostPath, `${config.scenarioId}: no host path for custom mount ${index}`);
      // an empty target defaults the app to the host path's basename; a relative target is mounted under
      // /sandbox (resolveOpenshellMountTarget), e.g. basename 'e2e-default' → /sandbox/e2e-default
      const sandboxPath = mount.target ? resolveSandboxTarget(mount.target) : `/sandbox/${basename(hostPath)}`;
      const mountLabel = `mount ${index} (${hostPath} → ${sandboxPath})`;

      if (!liveHostMounts) {
        const present = await shell.runShellCommand(
          `test -d '${sandboxPath}' && printf 'D${index}=%s\\n' yes || printf 'D${index}=%s\\n' no`,
          new RegExp(`D${index}=(yes|no)`),
        );
        expect(
          present[1] === 'yes' ? 'present in sandbox' : 'missing in sandbox',
          `${mountLabel}: custom path should exist after upload on Windows/Podman`,
        ).toBe('present in sandbox');
        continue;
      }

      // host → sandbox: a file created on the host after creation is visible through the mount
      const fromHost = `from-host-${index}.txt`;
      await writeFile(join(hostPath, fromHost), 'qe');
      const visible = await shell.runShellCommand(
        `test -f '${sandboxPath}/${fromHost}' && printf 'R${index}=%s\\n' yes || printf 'R${index}=%s\\n' no`,
        new RegExp(`R${index}=(yes|no)`),
      );
      expect(
        visible[1] === 'yes' ? 'visible in sandbox' : 'missing in sandbox',
        `${mountLabel}: file created on the host after creation (missing = folder copied, not mounted)`,
      ).toBe('visible in sandbox');

      // sandbox → host: writes are denied on read-only mounts and reach the host on read-write ones
      const fromSandbox = `from-sandbox-${index}.txt`;
      const write = await shell.runShellCommand(
        `touch '${sandboxPath}/${fromSandbox}' 2>/dev/null && printf 'W${index}=%s\\n' ok || printf 'W${index}=%s\\n' denied`,
        new RegExp(`W${index}=(ok|denied)`),
      );
      const writeOutcome = write[1] === 'ok' ? 'write allowed' : 'write denied';
      if (mount.readOnly) {
        expect(writeOutcome, `${mountLabel}: write from the sandbox to a read-only mount`).toBe('write denied');
      } else {
        expect(writeOutcome, `${mountLabel}: write from the sandbox to a read-write mount`).toBe('write allowed');
        await expect
          .poll(
            async () => {
              try {
                await stat(join(hostPath, fromSandbox));
                return 'on host';
              } catch {
                return 'missing on host';
              }
            },
            { timeout: TIMEOUTS.SHORT, message: `${mountLabel}: file written in the sandbox` },
          )
          .toBe('on host');
      }
    }
  });

  const removeStep = buildStep(
    config,
    stepNumbers.remove,
    'Removes the sandbox',
    async ({ navigationBar, agentSandboxesPage }) => {
      await navigationBar.navigateToSandboxesPage();
      await agentSandboxesPage.removeSandbox(config.sandboxName);
      await expect(agentSandboxesPage.noSandboxesMessage.or(agentSandboxesPage.table)).toBeVisible();
    },
  );

  const steps: ScenarioStep<SandboxCtx>[] = [createStep, runningStatusStep];

  if (!hasSandbox) {
    steps.push({
      id: `${config.testIdPrefix}-${stepNumbers.statAfterCreate}`,
      title: 'Stat cards reflect the new sandbox',
      run: async ({ navigationBar, agentSandboxesPage }, ctx): Promise<void> => {
        assert(ctx.countsBefore, 'stat counts not captured during creation');
        await navigationBar.navigateToSandboxesPage();
        await agentSandboxesPage.waitForStatCounts({
          totalSessions: ctx.countsBefore.totalSessions + 1,
          activeSessions: ctx.countsBefore.activeSessions + 1,
        });
        const countsAfter = await agentSandboxesPage.getStatCounts();
        expect(countsAfter.configuredAgents).toBeGreaterThanOrEqual(ctx.countsBefore.configuredAgents);
      },
    });
  }

  steps.push(terminalStep, promptStep);
  if (hasSandbox) {
    steps.push(policyStep);
  }
  steps.push(removeStep);

  if (!hasSandbox) {
    steps.push({
      id: `${config.testIdPrefix}-${stepNumbers.statAfterRemove}`,
      title: 'Stat cards reflect sandbox removal',
      run: async ({ navigationBar, agentSandboxesPage }, ctx): Promise<void> => {
        assert(ctx.countsBefore, 'stat counts not captured during creation');
        await navigationBar.navigateToSandboxesPage();
        await agentSandboxesPage.waitForStatCounts({
          totalSessions: ctx.countsBefore.totalSessions,
          activeSessions: ctx.countsBefore.activeSessions,
        });
      },
    });
  }

  registerScenarioLifecycleTests(test, { setup, teardown, steps });
}

/** Path inside the sandbox of a mount target; `$SOURCES/...` targets live under /sandbox. */
function resolveSandboxTarget(target: string): string {
  return target.startsWith(SOURCES_PREFIX) ? `/sandbox/${target.slice(SOURCES_PREFIX.length)}` : target;
}
