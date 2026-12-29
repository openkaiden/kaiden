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

import { beforeEach, describe, expect, test, vi } from 'vitest';

import { CliToolRegistry } from '/@/plugin/cli-tool-registry.js';
import type { Proxy as ProxyService } from '/@/plugin/proxy.js';
import { Exec } from '/@/plugin/util/exec.js';
import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { CliToolInfo } from '/@api/cli-tool-info.js';

import { OpenshellImageBuilder } from './openshell-image-builder.js';

vi.mock(import('/@/plugin/cli-tool-registry.js'));
vi.mock(import('/@/plugin/util/exec.js'));

const REGISTERED_PATH = '/storage/bin/openshell-build-image';

const REGISTERED_TOOL: CliToolInfo = {
  id: 'openshell.openshell-image-builder',
  name: 'openshell-image-builder',
  description: '',
  displayName: 'OpenShell Image Builder',
  state: 'registered',
  extensionInfo: { id: 'openshell', label: 'OpenShell' },
  path: REGISTERED_PATH,
  canUpdate: false,
  canInstall: true,
};

const apiSender: ApiSenderType = {
  send: vi.fn(),
  receive: vi.fn(),
};

let exec: Exec;
let imageBuilder: OpenshellImageBuilder;

beforeEach(() => {
  vi.resetAllMocks();
  exec = new Exec({} as unknown as ProxyService);
  const cliToolRegistry = new CliToolRegistry(apiSender);
  vi.mocked(CliToolRegistry.prototype.getCliToolInfos).mockReturnValue([REGISTERED_TOOL]);
  vi.mocked(exec.exec).mockResolvedValue({ command: '', stdout: '', stderr: '' });
  imageBuilder = new OpenshellImageBuilder(exec, cliToolRegistry);
});

describe('getCliPath', () => {
  test('returns the path of the registered openshell-image-builder tool', () => {
    expect(imageBuilder.getCliPath()).toBe(REGISTERED_PATH);
  });

  test.each([
    { description: 'no tool is registered', tools: [] },
    { description: 'the registered tool has no path', tools: [{ ...REGISTERED_TOOL, path: undefined }] },
    {
      description: 'only other tools are registered',
      tools: [{ ...REGISTERED_TOOL, id: 'openshell.openshell', name: 'openshell', path: '/bin/openshell' }],
    },
  ])('falls back to the openshell-build-image binary name when $description', ({ tools }) => {
    vi.mocked(CliToolRegistry.prototype.getCliToolInfos).mockReturnValue(tools);

    expect(imageBuilder.getCliPath()).toBe('openshell-build-image');
  });
});

describe('getVersion', () => {
  test('returns the trimmed version output', async () => {
    vi.mocked(exec.exec).mockResolvedValue({ command: '', stdout: 'openshell-build-image 0.15.0\n', stderr: '' });

    await expect(imageBuilder.getVersion()).resolves.toBe('openshell-build-image 0.15.0');
    expect(exec.exec).toHaveBeenCalledWith(REGISTERED_PATH, ['--version']);
  });

  test('rethrows the failure detail', async () => {
    vi.mocked(exec.exec).mockRejectedValue(new Error('not found'));

    await expect(imageBuilder.getVersion()).rejects.toThrow('not found');
  });
});

describe('buildImage', () => {
  test('reports the end of the builder output', async () => {
    vi.mocked(exec.exec).mockRejectedValue(
      Object.assign(new Error('Command execution failed with exit code 1'), {
        stderr: 'STEP 1\n[vm-build] Hint: retry with a larger --vm-memory value\n\nError: VM build failed\n',
      }),
    );

    await expect(imageBuilder.buildImage('my-image:latest', { runtime: 'vm', from: 'base:1.0' })).rejects.toThrow(
      /^Command execution failed with exit code 1: \[vm-build\] Hint: retry with a larger --vm-memory value\nError: VM build failed$/,
    );
  });

  test('passes the rootfs tarball path before the tag', async () => {
    await imageBuilder.buildImage('my-image:latest', {
      runtime: 'vm',
      from: 'base:1.0',
      vmOutput: '/tmp/build/rootfs.tar',
    });

    expect(exec.exec).toHaveBeenCalledWith(
      REGISTERED_PATH,
      ['--runtime', 'vm', '--from', 'base:1.0', '--vm-output', '/tmp/build/rootfs.tar', 'my-image:latest'],
      { cwd: undefined },
    );
  });

  test('passes the VM memory before the tag', async () => {
    await imageBuilder.buildImage('my-image:latest', { runtime: 'vm', from: 'base:1.0', vmMemory: 8192 });

    expect(exec.exec).toHaveBeenCalledWith(
      REGISTERED_PATH,
      ['--runtime', 'vm', '--from', 'base:1.0', '--vm-memory', '8192', 'my-image:latest'],
      { cwd: undefined },
    );
  });

  test('passes runtime, base image, addons in order and the tag', async () => {
    await imageBuilder.buildImage('my-image:latest', {
      runtime: 'podman',
      from: 'quay.io/project/base:1.0',
      addons: ['quay.io/addons/first:1', 'quay.io/addons/second:2'],
      cwd: '/workspace',
    });

    expect(exec.exec).toHaveBeenCalledWith(
      REGISTERED_PATH,
      [
        '--runtime',
        'podman',
        '--from',
        'quay.io/project/base:1.0',
        '--addon',
        'quay.io/addons/first:1',
        '--addon',
        'quay.io/addons/second:2',
        'my-image:latest',
      ],
      { cwd: '/workspace' },
    );
  });

  test('omits --addon when no addons are given', async () => {
    await imageBuilder.buildImage('my-image:latest', { runtime: 'vm', from: 'base:1.0' });

    expect(exec.exec).toHaveBeenCalledWith(
      REGISTERED_PATH,
      ['--runtime', 'vm', '--from', 'base:1.0', 'my-image:latest'],
      { cwd: undefined },
    );
  });

  test('rethrows the failure detail', async () => {
    vi.mocked(exec.exec).mockRejectedValue(new Error('build failed'));

    await expect(imageBuilder.buildImage('my-image:latest', { runtime: 'docker', from: 'base:1.0' })).rejects.toThrow(
      'build failed',
    );
  });
});
