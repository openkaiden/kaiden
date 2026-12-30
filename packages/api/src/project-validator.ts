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

import { PROJECT_NAME_PATTERN } from './project-info.js';

/**
 * Rules for project names.
 * Stateless and decorator-free (the renderer build does not support decorators): main binds it as a singleton, the renderer uses a shared instance.
 */
export class ProjectValidator {
  /** Valid and available name based on the folder name, or an empty string when the folder name has no usable character. */
  suggestName(folder: string, existingNames: readonly string[] = []): string {
    const basename =
      folder
        .split(/[\\/]/)
        .filter(part => part)
        .at(-1) ?? '';
    const name = basename
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    if (!name) {
      return '';
    }

    let suggestion = name;
    let count = 2;
    while (existingNames.includes(suggestion)) {
      suggestion = `${name}-${count++}`;
    }
    return suggestion;
  }

  getNameValidationError(name: string, existingNames: readonly string[] = []): string | undefined {
    if (!PROJECT_NAME_PATTERN.test(name)) {
      return 'Invalid project name: use lowercase letters and digits, separated by single hyphens';
    }
    if (existingNames.includes(name)) {
      return `Project "${name}" already exists`;
    }
    return undefined;
  }
}
