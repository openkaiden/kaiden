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

import { getModelId } from '/@/kaiden/lib/models/models-utils';
import { addons } from '/@/kaiden/stores/addons';
import type { WorkspaceCreateDraft } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { mcpRemoteServerInfos } from '/@/kaiden/stores/mcp-remote-servers';
import { skillInfos } from '/@/kaiden/stores/skills';
import type {
  AgentSandboxConfiguration,
  AgentSandboxCreateOptions,
  AgentSandboxMount,
  NetworkConfiguration,
} from '/@api/agent-sandbox-info';
import type { ModelInfo } from '/@api/model-registry-info';
import type { DefaultSandboxSettings } from '/@api/onboarding-settings-info';
import { type GatewayInfo, isUsableGateway } from '/@api/openshell-gateway-info';

import { AddonUtils } from './addon-utils';
import type { CustomMount } from './AgentSandboxCreateStepFileSystem.svelte';

function mapNetworkSelection(value: string, hosts: string[]): NetworkConfiguration | undefined {
  const filtered = hosts.filter(h => h.trim() !== '');
  switch (value) {
    case 'registries':
    case 'blocked':
      return { mode: 'deny', hosts: filtered.length ? filtered : undefined };
    default:
      return undefined;
  }
}

function normalizeTildeToHome(p: string): string {
  return p.startsWith('~/') ? `$HOME/${p.slice(2)}` : p;
}

function getAgentSandboxConfiguration(
  agent: string,
  defaultSettings: DefaultSandboxSettings | undefined,
): AgentSandboxConfiguration | undefined {
  const config = defaultSettings?.defaultAgentSettings?.[agent]?.workspaceConfiguration;
  if (!config) return undefined;
  return {
    ...config,
    ...(config.mounts && {
      mounts: config.mounts.map(m => ({
        ...m,
        host: normalizeTildeToHome(m.host),
        target: normalizeTildeToHome(m.target),
      })),
    }),
  };
}

function buildMountsFrom(fileAccess: string, mounts: CustomMount[]): AgentSandboxMount[] | undefined {
  if (fileAccess !== 'custom') {
    return undefined;
  }
  const filtered = mounts
    .filter(m => m.host.trim() !== '')
    .map(m => {
      const host = m.host.trim();
      const trimmedTarget = m.target.trim();
      const basename = host.split(/[\\/]/).filter(Boolean).pop();
      const target = trimmedTarget !== '' ? trimmedTarget : (basename ?? host);
      return { host, target, ro: m.ro };
    });
  return filtered.length > 0 ? filtered : undefined;
}

/** Gateway to use when the user did not choose one: the active one, or the only one. */
export function getDefaultGateway(gateways: readonly GatewayInfo[]): GatewayInfo | undefined {
  const usable = gateways.filter(isUsableGateway);
  return usable.find(gateway => gateway.active) ?? (usable.length === 1 ? usable[0] : undefined);
}

export function buildSandboxCreateOptions(
  draft: WorkspaceCreateDraft,
  { name, model, defaultSettings }: { name: string; model: ModelInfo; defaultSettings?: DefaultSandboxSettings },
): AgentSandboxCreateOptions {
  const skills = get(skillInfos)
    .filter(s => draft.selectedSkillIds.includes(s.name))
    .map(s => s.path);
  const network = mapNetworkSelection(draft.selectedNetwork, draft.hostsByMode[draft.selectedNetwork] ?? []);

  const mcpServers = get(mcpRemoteServerInfos).filter(m => draft.selectedMcpIds.includes(m.id));
  const servers = mcpServers
    .filter(m => m.setupType === 'remote' || (!m.setupType && m.url))
    .map(m => ({ name: m.name, url: m.url }));
  const commands = mcpServers.flatMap(({ name, setupType, commandSpec }) =>
    setupType === 'package' && commandSpec
      ? [{ name, command: commandSpec.command, args: commandSpec.args, env: commandSpec.env }]
      : [],
  );
  const hasMcp = servers.length > 0 || commands.length > 0;

  return {
    project: draft.projectName,
    sourcePath: draft.projectName ? undefined : draft.sourcePath.trim() || undefined,
    agent: draft.selectedAgent,
    image: draft.customImage.trim() || undefined,
    model: getModelId(model),
    gateway: draft.selectedGateway,
    name,
    description: draft.description || undefined,
    skills: skills.length > 0 ? skills : undefined,
    network,
    hostPresets: network && draft.selectedHostPresetIds.length > 0 ? draft.selectedHostPresetIds : undefined,
    secrets: draft.selectedSecretIds.length > 0 ? [...draft.selectedSecretIds] : undefined,
    mounts: buildMountsFrom(draft.selectedFileAccess, draft.customMounts),
    mcp: hasMcp
      ? { ...(servers.length > 0 ? { servers } : {}), ...(commands.length > 0 ? { commands } : {}) }
      : undefined,
    sandboxConfiguration: getAgentSandboxConfiguration(draft.selectedAgent, defaultSettings),
    replaceConfig: draft.configExists && draft.configAction === 'replace' ? true : undefined,
    template: draft.selectedProjectId,
    addonImages: new AddonUtils().getSelectedAddonImages(get(addons), draft.selectedAddonIds),
  };
}
