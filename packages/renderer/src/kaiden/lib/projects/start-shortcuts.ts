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

import { get } from 'svelte/store';

import { buildSandboxCreateOptions, getDefaultGateway } from '/@/kaiden/lib/agent-sandboxes/sandbox-create-options';
import { getModelId } from '/@/kaiden/lib/models/models-utils';
import { applyProjectToDraft, createInitialDraft } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { disabledModels, isModelEnabled } from '/@/kaiden/stores/model-catalog';
import { catalogModels } from '/@/kaiden/stores/models';
import { openshellGateways } from '/@/kaiden/stores/openshell-gateways';
import { allOpenshellSandboxes } from '/@/kaiden/stores/openshell-sandboxes';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import type { AgentSandboxCreateOptions } from '/@api/agent-sandbox-info';
import { NavigationPage } from '/@api/navigation-page';
import type { DefaultSandboxSettings } from '/@api/onboarding-settings-info';
import type { ProjectInfo, ProjectStartShortcut } from '/@api/project-info';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import { getNextSandboxName } from './sandbox-name';

/** Name of the template of the shortcut, or its id once the template is deleted. */
export function getStartShortcutLabel(
  { template }: Pick<ProjectStartShortcut, 'template'>,
  templates: readonly SandboxTemplateInfo[],
): string {
  return templates.find(({ id }) => id === template)?.name ?? template;
}

async function getShortcutCreateOptions(
  project: ProjectInfo,
  shortcut: ProjectStartShortcut,
): Promise<AgentSandboxCreateOptions> {
  const template = get(sandboxTemplateInfos).find(({ id }) => id === shortcut.template);
  if (!template) {
    throw new Error(`The sandbox template "${shortcut.template}" no longer exists`);
  }
  const model = get(catalogModels).find(
    candidate =>
      getModelId(candidate) === shortcut.model &&
      isModelEnabled(get(disabledModels), candidate.providerId, candidate.label),
  );
  if (!model) {
    throw new Error(`The model "${shortcut.model.split('::')[1] ?? shortcut.model}" is not available`);
  }
  const gateway = getDefaultGateway(get(openshellGateways));
  if (!gateway) {
    throw new Error('No gateway is active. Select one in the New sandbox wizard');
  }

  const draft = createInitialDraft();
  draft.projectName = project.name;
  draft.selectedGateway = gateway.name;
  draft.selectedAgent = shortcut.agent;
  applyProjectToDraft(template, draft);

  const sandboxes = get(allOpenshellSandboxes).filter(({ gatewayName }) => gatewayName === gateway.name);
  return buildSandboxCreateOptions(draft, {
    name: getNextSandboxName(project.name, template.name, sandboxes),
    model,
    defaultSettings: await window.getConfigurationValue<DefaultSandboxSettings>('onboarding.defaultWorkspaceSettings'),
  });
}

/** Creates a sandbox from the shortcut and shows the sandboxes. A failure is reported to the user. */
export async function startShortcut(project: ProjectInfo, shortcut: ProjectStartShortcut): Promise<void> {
  try {
    const options = await getShortcutCreateOptions(project, shortcut);
    handleNavigation({ page: NavigationPage.AGENT_SANDBOXES });
    await window.createAgentSandbox(options);
  } catch (err: unknown) {
    console.error(`Failed to start a sandbox in project "${project.name}"`, err);
    await window.showMessageBox({
      title: 'Agent Sandbox',
      type: 'error',
      message: `Error while creating sandbox: ${err instanceof Error ? err.message : String(err)}`,
      buttons: ['OK'],
    });
  }
}
