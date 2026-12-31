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

import { agentSandboxValidator } from '/@/kaiden/lib/agent-sandboxes/agent-sandbox-validator';
import { SANDBOX_NAME_MAX_LENGTH } from '/@api/agent-sandbox-info';

/**
 * Name of the next sandbox of a project: `<project>-<template>-<n>`, with the first number that is not taken.
 * The text before the number is shortened to respect the maximum length of a sandbox name.
 */
export function getNextSandboxName(project: string, template: string, sandboxes: { name: string }[]): string {
  const base = agentSandboxValidator.sanitizeDns1123Label(`${project}-${template}`);
  for (let n = 1; ; n++) {
    const suffix = `-${n}`;
    const name = `${base.slice(0, SANDBOX_NAME_MAX_LENGTH - suffix.length).replace(/-$/, '')}${suffix}`;
    if (!agentSandboxValidator.isSandboxNameTaken(name, sandboxes)) {
      return name;
    }
  }
}
