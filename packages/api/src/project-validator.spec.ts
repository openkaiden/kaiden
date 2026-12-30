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

import { ProjectValidator } from './project-validator.js';

let validator: ProjectValidator;

beforeEach(() => {
  validator = new ProjectValidator();
});

describe('suggestName', () => {
  test.each([
    { folder: '/code/api', expected: 'api' },
    { folder: '/code/api/', expected: 'api' },
    { folder: 'C:\\code\\My App', expected: 'my-app' },
    { folder: '/code/Café_Menu (v2)', expected: 'cafe-menu-v2' },
    { folder: '/code/.dotfiles', expected: 'dotfiles' },
    { folder: '/code/日本', expected: '' },
    { folder: '/', expected: '' },
  ])('suggests "$expected" for $folder', ({ folder, expected }) => {
    expect(validator.suggestName(folder)).toBe(expected);
  });

  test('adds the first available number when the name is taken', () => {
    expect(validator.suggestName('/code/api', ['api'])).toBe('api-2');
    expect(validator.suggestName('/code/api', ['api', 'api-2', 'api-4'])).toBe('api-3');
  });
});

describe('getNameValidationError', () => {
  const invalid = 'Invalid project name: use lowercase letters and digits, separated by single hyphens';

  test.each([
    { name: '', error: invalid },
    { name: 'My App', error: invalid },
    { name: 'my--app', error: invalid },
    { name: 'api', error: 'Project "api" already exists' },
    { name: 'my-app', error: undefined },
  ])('returns $error for "$name"', ({ name, error }) => {
    expect(validator.getNameValidationError(name, ['api'])).toBe(error);
  });
});
