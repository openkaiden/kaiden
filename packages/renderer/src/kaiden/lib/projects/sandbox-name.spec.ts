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

import { agentSandboxValidator } from '/@/kaiden/lib/agent-sandboxes/agent-sandbox-validator';

import { getNextSandboxName } from './sandbox-name';

test.each([
  { project: 'api', template: 'Web', taken: [], expected: 'api-web-1' },
  { project: 'api', template: 'Web', taken: ['api-web-1', 'api-web-3'], expected: 'api-web-2' },
  { project: 'api', template: 'Fix & review!', taken: [], expected: 'api-fix-review-1' },
  { project: 'api', template: '修复', taken: [], expected: 'api-1' },
  { project: 'payments-api', template: 'Feature work', taken: [], expected: 'payments-api-feat-1' },
  { project: 'payments-gateway', template: 'Web', taken: [], expected: 'payments-gateway-1' },
  { project: 'a-very-long-project-name', template: 'Web', taken: [], expected: 'a-very-long-proje-1' },
  {
    project: 'payments-api',
    template: 'Feature work',
    taken: Array.from({ length: 9 }, (_, i) => `payments-api-feat-${i + 1}`),
    expected: 'payments-api-fea-10',
  },
])('names a sandbox of $project from $template "$expected"', ({ project, template, taken, expected }) => {
  const name = getNextSandboxName(
    project,
    template,
    taken.map(other => ({ name: other })),
  );

  expect(name).toBe(expected);
  expect(agentSandboxValidator.getSandboxNameValidationError(name)).toBeUndefined();
});
