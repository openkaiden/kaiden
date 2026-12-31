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

import { beforeEach, describe, expect, test } from 'vitest';

import {
  applyProjectToDraft,
  createInitialDraft,
  resetDraft,
  wizard,
} from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { mcpRemoteServerInfos } from '/@/kaiden/stores/mcp-remote-servers';
import { skillInfos } from '/@/kaiden/stores/skills';
import type { ModelInfo } from '/@api/model-registry-info';
import type { GatewayInfo } from '/@api/openshell-gateway-info';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import { buildSandboxCreateOptions, getDefaultGateway } from './sandbox-create-options';

const template: SandboxTemplateInfo = {
  id: 'feature',
  name: 'Feature work',
  folder: '/code/api',
  skills: ['review'],
  mcpServers: ['github'],
  knowledges: [],
  secrets: ['token'],
  filesystem: { mode: 'custom', mounts: [{ host: '/data', target: '/data', ro: true }] },
  network: { mode: 'deny', hosts: ['example.com'] },
};
const model: ModelInfo = {
  providerId: 'claude',
  connectionId: 'cloud',
  connectionName: 'Cloud',
  type: 'cloud',
  llmMetadata: { name: 'anthropic' },
  label: 'sonnet',
};

beforeEach(() => {
  skillInfos.set([
    { name: 'review', description: '', path: '/skills/review', enabled: true, managed: false },
    { name: 'other', description: '', path: '/skills/other', enabled: true, managed: false },
  ]);
  mcpRemoteServerInfos.set([
    {
      id: 'github',
      infos: { internalProviderId: '', serverId: '', remoteId: 0 },
      name: 'GitHub',
      description: '',
      url: 'https://mcp.example.com',
      tools: {},
    },
  ]);
  resetDraft();
});

test('builds the options of a draft filled from a template, leaving the wizard untouched', () => {
  const draft = createInitialDraft();
  draft.projectName = 'api';
  draft.selectedGateway = 'kaiden';
  applyProjectToDraft(template, draft);

  expect(buildSandboxCreateOptions(draft, { name: 'api-feature-1', model })).toEqual({
    project: 'api',
    agent: 'opencode',
    model: 'anthropic::sonnet::',
    gateway: 'kaiden',
    name: 'api-feature-1',
    template: 'feature',
    skills: ['/skills/review'],
    secrets: ['token'],
    mcp: { servers: [{ name: 'GitHub', url: 'https://mcp.example.com' }] },
    mounts: [{ host: '/data', target: '/data', ro: true }],
    network: { mode: 'deny', hosts: ['example.com'] },
    addonImages: [],
  });
  expect(wizard.draft).toMatchObject({ projectName: undefined, selectedProjectId: undefined, sessionName: '' });
  expect(wizard.draft.selectedSkillIds).toEqual(['review', 'other']);
});

describe('getDefaultGateway', () => {
  const usable: GatewayInfo = {
    name: 'one',
    endpoint: 'http://localhost:1',
    canStart: false,
    canStop: false,
    gatewayState: { reachable: true, health: 'healthy', compatible: true },
  };
  const other: GatewayInfo = { ...usable, name: 'two' };
  const unreachable: GatewayInfo = { ...usable, name: 'off', active: true, gatewayState: undefined };

  test.each([
    { description: 'the active one', gateways: [usable, { ...other, active: true }], expected: 'two' },
    { description: 'the only usable one', gateways: [unreachable, usable], expected: 'one' },
    { description: 'none when several could be used', gateways: [usable, other], expected: undefined },
    { description: 'none when none is usable', gateways: [unreachable], expected: undefined },
  ])('is $description', ({ gateways, expected }) => {
    expect(getDefaultGateway(gateways)?.name).toBe(expected);
  });
});
