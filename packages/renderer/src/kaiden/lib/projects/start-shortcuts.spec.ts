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

import { expect, test } from 'vitest';

import type { ProjectStartShortcut } from '/@api/project-info';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import { getStartShortcutLabel } from './start-shortcuts';

const template: SandboxTemplateInfo = {
  id: 'feature',
  name: 'Feature work',
  folder: '/code/api',
  skills: [],
  mcpServers: [],
  knowledges: [],
  secrets: [],
  filesystem: { mode: 'workspace', mounts: [] },
  network: { mode: 'deny' },
};
const shortcut: ProjectStartShortcut = { id: '1', template: 'feature', agent: 'claude', model: 'anthropic::sonnet::' };

test.each([
  { description: 'the name of its template', templates: [template], label: 'Feature work' },
  { description: 'the new name of a renamed template', templates: [{ ...template, name: 'New' }], label: 'New' },
  { description: 'the id of a deleted template', templates: [{ ...template, id: 'other' }], label: 'feature' },
])('labels a shortcut with $description', ({ templates, label }) => {
  expect(getStartShortcutLabel(shortcut, templates)).toBe(label);
});
