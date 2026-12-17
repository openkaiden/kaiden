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

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Container } from 'inversify';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { ExtensionContextSymbol } from '/@/inject/symbol';

import { AdmissionHookHelper } from './admission-hook-helper';

vi.mock(import('node:fs'));
vi.mock(import('node:fs/promises'));

const EXTENSION_PATH = '/extensions/openshell-podman-gateway';
const DEV_HOOK_DIR = join(EXTENSION_PATH, 'assets', `${process.platform}-${process.arch}`);

let admissionHookHelper: AdmissionHookHelper;

beforeEach(async () => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();

  const container = new Container();
  container.bind(AdmissionHookHelper).toSelf();
  container.bind(ExtensionContextSymbol).toConstantValue({ extensionUri: { fsPath: EXTENSION_PATH } });

  admissionHookHelper = await container.getAsync<AdmissionHookHelper>(AdmissionHookHelper);
});

describe('getHookDirectory', () => {
  test('returns the resources folder in production mode', () => {
    vi.stubEnv('PROD', true);
    Object.defineProperty(process, 'resourcesPath', { value: '/resources', configurable: true });
    vi.mocked(existsSync).mockReturnValue(true);

    expect(admissionHookHelper.getHookDirectory()).toBe(join('/resources', 'openshell-admission-hook'));
    expect(existsSync).toHaveBeenCalledWith(join('/resources', 'openshell-admission-hook', 'openshell-admission-hook'));
  });

  test.each([
    { case: 'undefined', value: undefined },
    { case: 'not a string', value: 42 },
    { case: 'empty', value: '' },
  ])('returns undefined in production mode when resourcesPath is $case', ({ value }) => {
    vi.stubEnv('PROD', true);
    Object.defineProperty(process, 'resourcesPath', { value, configurable: true });
    vi.mocked(existsSync).mockReturnValue(true);

    expect(admissionHookHelper.getHookDirectory()).toBeUndefined();
  });

  test('returns undefined in production mode when resourcesPath does not exist on process', () => {
    vi.stubEnv('PROD', true);
    Reflect.deleteProperty(process, 'resourcesPath');
    vi.mocked(existsSync).mockReturnValue(true);

    expect(admissionHookHelper.getHookDirectory()).toBeUndefined();
  });

  test('returns the extension assets folder in development mode', () => {
    vi.stubEnv('PROD', false);
    vi.mocked(existsSync).mockReturnValue(true);

    expect(admissionHookHelper.getHookDirectory()).toBe(DEV_HOOK_DIR);
    expect(existsSync).toHaveBeenCalledWith(join(DEV_HOOK_DIR, 'openshell-admission-hook'));
  });

  test('returns undefined when the binary is missing', () => {
    vi.stubEnv('PROD', false);
    vi.mocked(existsSync).mockReturnValue(false);

    expect(admissionHookHelper.getHookDirectory()).toBeUndefined();
  });
});

// a header field, without its trailing NUL bytes
function tarField(header: Buffer, offset: number, length: number): string {
  return header
    .subarray(offset, offset + length)
    .toString('utf-8')
    .replace(/\0+$/, '');
}

function expectTarHeader(header: Buffer, entry: { name: string; type: string; size: number }): void {
  expect(tarField(header, 0, 100)).toBe(entry.name);
  expect(tarField(header, 100, 8)).toBe('0000755');
  expect(tarField(header, 108, 8)).toBe('0000000');
  expect(tarField(header, 116, 8)).toBe('0000000');
  expect(parseInt(tarField(header, 124, 12), 8)).toBe(entry.size);
  expect(tarField(header, 156, 1)).toBe(entry.type);
  expect(tarField(header, 257, 6)).toBe('ustar');
  expect(tarField(header, 263, 2)).toBe('00');
  // the checksum is the sum of the header bytes, counting its own field as spaces
  const withBlankChecksum = Buffer.from(header);
  withBlankChecksum.fill(' ', 148, 156);
  const expectedChecksum = withBlankChecksum.reduce((sum, byte) => sum + byte, 0);
  expect(parseInt(tarField(header, 148, 8).trim(), 8)).toBe(expectedChecksum);
}

describe('createHookArchive', () => {
  test('returns a tar archive of the hook binary in the container folder, marked executable', async () => {
    const binary = Buffer.alloc(700, 'x');
    vi.mocked(readFile).mockResolvedValue(binary);

    const archive = await admissionHookHelper.createHookArchive('/hook', '/kaiden-hook');

    expect(readFile).toHaveBeenCalledWith(join('/hook', 'openshell-admission-hook'));
    // folder header, file header, content padded to 1024 bytes, then two empty blocks
    expect(archive).toHaveLength(512 + 512 + 1024 + 1024);
    expectTarHeader(archive.subarray(0, 512), { name: 'kaiden-hook/', type: '5', size: 0 });
    expectTarHeader(archive.subarray(512, 1024), {
      name: 'kaiden-hook/openshell-admission-hook',
      type: '0',
      size: binary.length,
    });
    expect(archive.subarray(1024, 1024 + binary.length)).toEqual(binary);
    expect(archive.subarray(1024 + binary.length).every(byte => byte === 0)).toBe(true);
  });

  test('does not pad a hook binary whose size is a multiple of the tar block size', async () => {
    vi.mocked(readFile).mockResolvedValue(Buffer.alloc(1024, 'x'));

    const archive = await admissionHookHelper.createHookArchive('/hook', '/kaiden-hook');

    expect(archive).toHaveLength(512 + 512 + 1024 + 1024);
  });

  test('rejects when the hook binary cannot be read', async () => {
    const readError = new Error('ENOENT: no such file or directory');
    vi.mocked(readFile).mockRejectedValue(readError);

    await expect(admissionHookHelper.createHookArchive('/hook', '/kaiden-hook')).rejects.toBe(readError);
  });
});
