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

import { strict as assert } from 'node:assert';
import { constants } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { arch, tmpdir } from 'node:os';
import { join } from 'node:path';

import { OpenShellClient } from '@ai-openshell/sdk';
import { BeginRootfsTarStagingResponseSchema } from '@ai-openshell/sdk/raw';
import { create } from '@bufbuild/protobuf';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { GRPC_CALL_TIMEOUT_MS } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { OpenshellImageBuilder } from '/@/plugin/openshell-cli/openshell-image-builder.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import { isMac } from '/@/util.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';

import { SandboxImageBuilder } from './sandbox-image-builder.js';

vi.mock(import('node:fs/promises'));
vi.mock(import('node:os'));
vi.mock(import('/@/plugin/openshell-cli/openshell-image-builder.js'));
vi.mock(import('/@/plugin/openshell-cli/openshell-sdk-client-manager.js'));
vi.mock(import('/@/util.js'));

const BASE_IMAGE = 'ghcr.io/openkaiden/openshell-image-opencode:1';
const GIT_ADDON = 'ghcr.io/openkaiden/git:2';
const PNPM_ADDON = 'ghcr.io/openkaiden/pnpm:3';
const BUILD_DIRECTORY = '/tmp/kaiden-sandbox-image-abc123';
const UPLOAD_PATH = '/state/rootfs-tar-staging/slot/rootfs.tar';

const LOCAL_GATEWAY: GatewayInfo = {
  canStop: true,
  canStart: false,
  name: 'kaiden-local',
  endpoint: 'http://127.0.0.1:29670',
  type: 'local',
  is_remote: false,
};

const beginRootfsTarStaging = vi.fn<OpenShellClient['raw']['beginRootfsTarStaging']>();

let openshellImageBuilder: OpenshellImageBuilder;
let openshellSdkClientManager: OpenshellSdkClientManager;
let sandboxImageBuilder: SandboxImageBuilder;

beforeEach(() => {
  vi.resetAllMocks();
  openshellImageBuilder = Object.create(OpenshellImageBuilder.prototype);
  openshellSdkClientManager = Object.create(OpenshellSdkClientManager.prototype);
  vi.mocked(openshellImageBuilder.buildImage).mockResolvedValue(undefined);
  const client: OpenShellClient = Object.assign(Object.create(OpenShellClient.prototype), {
    raw: { beginRootfsTarStaging },
  });
  vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue(client);
  beginRootfsTarStaging.mockResolvedValue(
    create(BeginRootfsTarStagingResponseSchema, { stagingToken: 'staging-token', uploadPath: UPLOAD_PATH }),
  );
  vi.mocked(isMac).mockReturnValue(true);
  vi.mocked(arch).mockReturnValue('arm64');
  vi.mocked(tmpdir).mockReturnValue('/tmp');
  vi.mocked(mkdtemp).mockResolvedValue(BUILD_DIRECTORY);
  vi.mocked(stat, { partial: true }).mockResolvedValue({ size: 1024 });
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ config: { Env: ['PATH=/usr/local/bin'] } }));
  vi.mocked(copyFile).mockResolvedValue(undefined);
  vi.mocked(rm).mockResolvedValue(undefined);
  sandboxImageBuilder = new SandboxImageBuilder(openshellImageBuilder, openshellSdkClientManager);
});

describe('gateways that cannot use a local build', () => {
  test.each([
    { description: 'a remote gateway', gateway: { ...LOCAL_GATEWAY, type: 'remote', driver: 'podman' } },
    { description: 'a gateway on another host', gateway: { ...LOCAL_GATEWAY, is_remote: true, driver: 'podman' } },
    { description: 'a gateway without a type', gateway: { ...LOCAL_GATEWAY, type: undefined, driver: 'podman' } },
    { description: 'a docker gateway', gateway: { ...LOCAL_GATEWAY, driver: 'docker' } },
    { description: 'a gateway without a driver', gateway: { ...LOCAL_GATEWAY, driver: undefined } },
  ] satisfies { description: string; gateway: GatewayInfo }[])('builds nothing on $description', async ({
    gateway,
  }) => {
    await expect(sandboxImageBuilder.build(gateway, BASE_IMAGE, [GIT_ADDON])).resolves.toBeUndefined();

    expect(openshellImageBuilder.buildImage).not.toHaveBeenCalled();
  });

  test.each([
    { description: 'Linux', mac: false, cpu: 'arm64' },
    { description: 'an Intel Mac', mac: true, cpu: 'x64' },
  ] satisfies {
    description: string;
    mac: boolean;
    cpu: NodeJS.Architecture;
  }[])('builds nothing on a VM gateway on $description', async ({ mac, cpu }) => {
    vi.mocked(isMac).mockReturnValue(mac);
    vi.mocked(arch).mockReturnValue(cpu);

    await expect(
      sandboxImageBuilder.build({ ...LOCAL_GATEWAY, driver: 'vm' }, BASE_IMAGE, [GIT_ADDON]),
    ).resolves.toBeUndefined();

    expect(openshellImageBuilder.buildImage).not.toHaveBeenCalled();
  });
});

describe('podman gateway', () => {
  const PODMAN_GATEWAY: GatewayInfo = { ...LOCAL_GATEWAY, driver: 'podman' };

  test('builds the addons in order on the given image and starts from the built tag', async () => {
    const result = await sandboxImageBuilder.build(PODMAN_GATEWAY, BASE_IMAGE, [GIT_ADDON, PNPM_ADDON]);

    const [tag, options] = vi.mocked(openshellImageBuilder.buildImage).mock.calls[0] ?? [];
    expect(tag).toMatch(/^localhost\/kaiden-sandbox:[0-9a-f]{16}$/);
    expect(options).toEqual({
      runtime: 'podman',
      from: BASE_IMAGE,
      addons: [GIT_ADDON, PNPM_ADDON],
    });
    expect(result).toEqual({ image: tag });
    expect(mkdtemp).not.toHaveBeenCalled();
  });

  test('names the image after its base and ordered addons', async () => {
    const first = await sandboxImageBuilder.build(PODMAN_GATEWAY, BASE_IMAGE, [GIT_ADDON, PNPM_ADDON]);
    const second = await sandboxImageBuilder.build(PODMAN_GATEWAY, BASE_IMAGE, [GIT_ADDON, PNPM_ADDON]);
    const otherOrder = await sandboxImageBuilder.build(PODMAN_GATEWAY, BASE_IMAGE, [PNPM_ADDON, GIT_ADDON]);
    const otherBase = await sandboxImageBuilder.build(PODMAN_GATEWAY, 'quay.io/other:1', [GIT_ADDON, PNPM_ADDON]);

    assert(first?.image);
    expect(second?.image).toBe(first.image);
    expect(otherOrder?.image).not.toBe(first.image);
    expect(otherBase?.image).not.toBe(first.image);
  });

  test('rethrows a build failure', async () => {
    vi.mocked(openshellImageBuilder.buildImage).mockRejectedValue(new Error('build failed'));

    await expect(sandboxImageBuilder.build(PODMAN_GATEWAY, BASE_IMAGE, [GIT_ADDON])).rejects.toThrow('build failed');
  });
});

describe('VM gateway on Apple Silicon', () => {
  const VM_GATEWAY: GatewayInfo = { ...LOCAL_GATEWAY, driver: 'vm' };

  test('builds a rootfs tarball, stages it on the gateway and returns its token', async () => {
    const result = await sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON, PNPM_ADDON]);

    expect(mkdtemp).toHaveBeenCalledWith(join('/tmp', 'kaiden-sandbox-image-'));
    const rootfsTar = join(BUILD_DIRECTORY, 'rootfs.tar');
    expect(openshellImageBuilder.buildImage).toHaveBeenCalledWith(
      expect.stringMatching(/^localhost\/kaiden-sandbox:[0-9a-f]{16}$/),
      {
        runtime: 'vm',
        from: BASE_IMAGE,
        addons: [GIT_ADDON, PNPM_ADDON],
        vmOutput: rootfsTar,
      },
    );
    expect(openshellSdkClientManager.getClient).toHaveBeenCalledWith('kaiden-local');
    expect(beginRootfsTarStaging).toHaveBeenCalledWith(
      { workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE, fileName: 'rootfs.tar', sizeBytes: 1024n },
      { timeoutMs: GRPC_CALL_TIMEOUT_MS },
    );
    expect(copyFile).toHaveBeenCalledWith(rootfsTar, UPLOAD_PATH, constants.COPYFILE_FICLONE);
    expect(rm).toHaveBeenCalledWith(BUILD_DIRECTORY, { recursive: true, force: true });
    expect(result).toEqual({
      driverConfig: { rootfs_tar_staging_token: 'staging-token' },
      environment: { PATH: '/usr/local/bin' },
    });
  });

  test.each([
    {
      description: 'the variables of the addons',
      imageConfig: '{"config":{"Env":["CLAUDE_CODE_EXECUTABLE=/usr/local/bin/claude","OPTIONS=--a=1 --b=2","EMPTY="]}}',
      environment: { CLAUDE_CODE_EXECUTABLE: '/usr/local/bin/claude', OPTIONS: '--a=1 --b=2', EMPTY: '' },
    },
    {
      description: 'no variable without a name',
      imageConfig: '{"config":{"Env":["=value","A=b"]}}',
      environment: { A: 'b' },
    },
    { description: 'no variables when the image sets none', imageConfig: '{"config":{"Env":null}}', environment: {} },
    { description: 'no variables when the image has no settings', imageConfig: '{}', environment: {} },
  ])('returns $description', async ({ imageConfig, environment }) => {
    vi.mocked(readFile).mockResolvedValue(imageConfig);

    const result = await sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON]);

    expect(readFile).toHaveBeenCalledWith(join(BUILD_DIRECTORY, 'rootfs.tar.config.json'), 'utf-8');
    expect(result?.environment).toEqual(environment);
  });

  test.each([
    { description: 'is not valid JSON', imageConfig: '{"config":', error: 'JSON' },
    { description: 'has an unexpected shape', imageConfig: '{"config":{"Env":"invalid"}}', error: 'expected array' },
  ])('removes the build directory and stages nothing when the image configuration $description', async ({
    imageConfig,
    error,
  }) => {
    vi.mocked(readFile).mockResolvedValue(imageConfig);

    await expect(sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON])).rejects.toThrow(error);

    expect(beginRootfsTarStaging).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledWith(BUILD_DIRECTORY, { recursive: true, force: true });
  });

  test('removes the build directory and stages nothing when the build fails', async () => {
    vi.mocked(openshellImageBuilder.buildImage).mockRejectedValue(new Error('build failed'));

    await expect(sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON])).rejects.toThrow('build failed');

    expect(beginRootfsTarStaging).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledWith(BUILD_DIRECTORY, { recursive: true, force: true });
  });

  test.each([
    {
      description: 'the image configuration cannot be read',
      fail: (error: Error): unknown => vi.mocked(readFile).mockRejectedValue(error),
    },
    {
      description: 'the tarball cannot be read',
      fail: (error: Error): unknown => vi.mocked(stat).mockRejectedValue(error),
    },
    {
      description: 'the gateway client is unavailable',
      fail: (error: Error): unknown => vi.mocked(openshellSdkClientManager.getClient).mockRejectedValue(error),
    },
  ])('removes the build directory and stages nothing when $description', async ({ fail }) => {
    fail(new Error('not available'));

    await expect(sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON])).rejects.toThrow('not available');

    expect(beginRootfsTarStaging).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledWith(BUILD_DIRECTORY, { recursive: true, force: true });
  });

  test('removes the build directory when the gateway refuses the tarball', async () => {
    beginRootfsTarStaging.mockRejectedValue(new Error('archive too large'));

    await expect(sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON])).rejects.toThrow('archive too large');

    expect(copyFile).not.toHaveBeenCalled();
    expect(rm).toHaveBeenCalledWith(BUILD_DIRECTORY, { recursive: true, force: true });
  });

  test('removes the build directory when the tarball cannot be copied to the gateway', async () => {
    vi.mocked(copyFile).mockRejectedValue(new Error('no space left on device'));

    await expect(sandboxImageBuilder.build(VM_GATEWAY, BASE_IMAGE, [GIT_ADDON])).rejects.toThrow(
      'no space left on device',
    );

    expect(rm).toHaveBeenCalledWith(BUILD_DIRECTORY, { recursive: true, force: true });
  });
});
