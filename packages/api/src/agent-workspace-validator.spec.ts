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

import { beforeEach, expect, test } from 'vitest';

import { SANDBOX_NAME_MAX_LENGTH } from './agent-workspace-info.js';
import { AgentWorkspaceValidator } from './agent-workspace-validator.js';

let validator: AgentWorkspaceValidator;

beforeEach(() => {
  validator = new AgentWorkspaceValidator();
});

test('accepts valid lowercase names', () => {
  expect(validator.getSandboxNameValidationError('my-workspace')).toBeUndefined();
});

test('accepts names with digits', () => {
  expect(validator.getSandboxNameValidationError('test123')).toBeUndefined();
});

test('accepts single character name', () => {
  expect(validator.getSandboxNameValidationError('a')).toBeUndefined();
});

test('accepts names at exactly the maximum length', () => {
  const name = 'a'.repeat(SANDBOX_NAME_MAX_LENGTH);

  expect(validator.getSandboxNameValidationError(name)).toBeUndefined();
});

test('rejects names exceeding the maximum length', () => {
  const name = 'a'.repeat(SANDBOX_NAME_MAX_LENGTH + 1);

  expect(validator.getSandboxNameValidationError(name)).toBe(
    `Sandbox name must not exceed ${SANDBOX_NAME_MAX_LENGTH} characters`,
  );
});

test('rejects empty name', () => {
  expect(validator.getSandboxNameValidationError('')).toBe('Sandbox name must not be empty');
});

test('rejects names with spaces', () => {
  expect(validator.getSandboxNameValidationError('my workspace')).toBe(
    'Sandbox name must contain only lowercase letters (a-z), digits (0-9), and hyphens (-)',
  );
});

test('rejects names with uppercase letters', () => {
  expect(validator.getSandboxNameValidationError('MyWorkspace')).toBe(
    'Sandbox name must contain only lowercase letters (a-z), digits (0-9), and hyphens (-)',
  );
});

test('rejects names with special characters', () => {
  expect(validator.getSandboxNameValidationError('my_workspace!')).toBe(
    'Sandbox name must contain only lowercase letters (a-z), digits (0-9), and hyphens (-)',
  );
});

test('rejects names with leading hyphen', () => {
  expect(validator.getSandboxNameValidationError('-workspace')).toBe(
    'Sandbox name must not start or end with a hyphen',
  );
});

test('rejects names with trailing hyphen', () => {
  expect(validator.getSandboxNameValidationError('workspace-')).toBe(
    'Sandbox name must not start or end with a hyphen',
  );
});

test('rejects names with consecutive hyphens', () => {
  expect(validator.getSandboxNameValidationError('my--workspace')).toBe(
    'Sandbox name must not contain consecutive hyphens (--)',
  );
});

test('sanitizeDns1123Label lowercases and replaces spaces', () => {
  expect(validator.sanitizeDns1123Label('My App')).toBe('my-app');
});

test('sanitizeDns1123Label replaces special characters with hyphens', () => {
  expect(validator.sanitizeDns1123Label('my_app!v2')).toBe('my-app-v2');
});

test('sanitizeDns1123Label collapses consecutive hyphens', () => {
  expect(validator.sanitizeDns1123Label('my  app')).toBe('my-app');
});

test('sanitizeDns1123Label strips leading and trailing hyphens', () => {
  expect(validator.sanitizeDns1123Label(' My App ')).toBe('my-app');
});

test('sanitizeDns1123Label truncates to max length', () => {
  const long = 'a'.repeat(30);
  expect(validator.sanitizeDns1123Label(long)).toBe('a'.repeat(SANDBOX_NAME_MAX_LENGTH));
});

test('sanitizeDns1123Label returns empty for empty input', () => {
  expect(validator.sanitizeDns1123Label('')).toBe('');
});

test.each([
  'alpine',
  'quay.io/openkaiden/claude:1',
  'localhost:5000/my_org/my-addon:v1.2.3',
  `ghcr.io/openkaiden/git@sha256:${'a'.repeat(64)}`,
])('accepts the valid addon image %s', image => {
  expect(validator.getAddonImageValidationError(image)).toBeUndefined();
});

test('rejects an empty addon image', () => {
  expect(validator.getAddonImageValidationError('')).toBe('Addon image must not be empty');
});

test.each([
  'quay.io/a,b',
  ' quay.io/openkaiden/claude:1',
  'quay.io/openkaiden/my addon',
  'quay.io/OpenKaiden/claude',
  'quay.io:port/openkaiden/claude',
  'quay.io/openkaiden/claude:-1',
  'quay.io/openkaiden/claude@sha256:abc',
  `quay.io/openkaiden/claude@sha256:${'a'.repeat(64)}@x`,
])('rejects the invalid addon image "%s"', image => {
  expect(validator.getAddonImageValidationError(image)).toBe(
    `Addon image "${image}" is not a valid OCI image reference`,
  );
});

test.each([
  { name: 'my-sandbox', sandboxes: [{ name: 'my-sandbox' }], expected: true },
  { name: 'my-sandbox', sandboxes: [{ name: 'My-Sandbox' }], expected: true },
  { name: 'My-Sandbox', sandboxes: [{ name: 'my-sandbox' }], expected: true },
  { name: 'my-sandbox', sandboxes: [{ name: 'other' }], expected: false },
  { name: 'my-sandbox', sandboxes: [], expected: false },
])('validator.isSandboxNameTaken("$name", $sandboxes) is $expected', ({ name, sandboxes, expected }) => {
  expect(validator.isSandboxNameTaken(name, sandboxes)).toBe(expected);
});
