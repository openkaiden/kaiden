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

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { arch, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

import { inject, injectable } from 'inversify';
import z from 'zod';

import { GRPC_CALL_TIMEOUT_MS } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { type BuildImageRuntime, OpenshellImageBuilder } from '/@/plugin/openshell-cli/openshell-image-builder.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import { Exec } from '/@/plugin/util/exec.js';
import { isMac } from '/@/util.js';
import type { GatewayInfo } from '/@api/openshell-gateway-info.js';
import product from '/@product.json' with { type: 'json' };

/** The image part of a sandbox spec. */
export interface SandboxImage {
  /** Image the sandbox starts from. Absent when it boots from a staged rootfs tarball instead. */
  image?: string;
  /** Settings merged into the config of the gateway's compute driver. */
  driverConfig?: Record<string, string>;
  /** Variables of the image that the compute driver does not apply by itself. Absent when it does. */
  environment?: Record<string, string>;
}

/**
 * Adds addons to an image with `openshell-build-image`, using the build backend that matches the gateway's
 * compute driver.
 */
@injectable()
export class SandboxImageBuilder {
  private static readonly BUILT_IMAGE_REPOSITORY = `localhost/${product.artifactName}-sandbox`;
  /** The VM driver only looks for images with this name in the local container engine, never in a registry. */
  private static readonly VM_DRIVER_LOCAL_REPOSITORY = 'openshell/sandbox-from';
  private static readonly ROOTFS_TAR_NAME = 'rootfs.tar';
  private static readonly MIN_VM_MEMORY_MIB = 4096;
  private static readonly MAX_VM_MEMORY_MIB = 16_384;
  /** The part read from the OCI image configuration that the builder writes next to a rootfs tarball. */
  private static readonly IMAGE_CONFIG_SCHEMA = z.object({
    config: z.object({ Env: z.array(z.string()).nullish() }).nullish(),
  });

  constructor(
    @inject(OpenshellImageBuilder)
    private readonly openshellImageBuilder: OpenshellImageBuilder,
    @inject(OpenshellSdkClientManager)
    private readonly openshellSdkClientManager: OpenshellSdkClientManager,
    @inject(Exec)
    private readonly exec: Exec,
  ) {}

  /**
   * @param runtime the build backend given by {@link getRuntime} for this gateway
   * @param from the image to add the addons to
   * @param addonImages the addons to apply, in order
   */
  async build(
    gateway: GatewayInfo,
    runtime: BuildImageRuntime,
    from: string,
    addonImages: string[],
  ): Promise<SandboxImage> {
    const repository =
      gateway.driver === 'vm' && runtime !== 'vm'
        ? SandboxImageBuilder.VM_DRIVER_LOCAL_REPOSITORY
        : SandboxImageBuilder.BUILT_IMAGE_REPOSITORY;
    const tag = this.getTag(repository, from, addonImages);
    if (runtime === 'vm') {
      return this.buildRootfs(gateway, tag, from, addonImages);
    }
    // ponytail: built with the default connection of the container CLI, so a gateway running on another Podman machine
    // or Docker context does not find the image. Pass the gateway's connection to the builder if that is needed.
    await this.openshellImageBuilder.buildImage(tag, {
      runtime,
      from,
      addons: addonImages,
    });
    return { image: tag };
  }

  /**
   * The build backend for a gateway running on this host: its own container engine or, for the VM driver, the
   * builder's VM. That one needs macOS on Apple Silicon: elsewhere, the image is built with the local container
   * engine, from which the VM driver can load it.
   * Throws when the gateway cannot use an image built on this host.
   */
  async getRuntime(gateway: GatewayInfo): Promise<BuildImageRuntime> {
    if (gateway.type !== 'local' || gateway.is_remote) {
      throw new Error(`gateway "${gateway.name}" cannot use a sandbox image built on this computer: it is not local`);
    }
    if (gateway.driver === undefined) {
      throw new Error(`unable to build a sandbox image for gateway "${gateway.name}": its driver is unknown`);
    }
    if (gateway.driver !== 'vm' || (isMac() && arch() === 'arm64')) {
      return gateway.driver;
    }
    // same order as the VM driver, which must find the image in the engine that built it
    for (const engine of ['docker', 'podman'] as const) {
      try {
        await this.exec.exec(engine, ['version', '--format', '{{.Server.Version}}']);
        return engine;
      } catch (err: unknown) {
        console.debug(`[SandboxImageBuilder] ${engine} cannot build an image for gateway "${gateway.name}"`, err);
      }
    }
    throw new Error(
      `unable to build a sandbox image for gateway "${gateway.name}": install and start Docker or Podman to build it`,
    );
  }

  /**
   * One tag for each base and ordered list of addons. It names the image, it does not skip the build: the builder
   * runs each time and resolves the references again, so an unchanged image only costs the engine's layer cache.
   */
  private getTag(repository: string, from: string, addonImages: string[]): string {
    const digest = createHash('sha256')
      .update(JSON.stringify([from, ...addonImages]))
      .digest('hex');
    return `${repository}:${digest.slice(0, 16)}`;
  }

  /**
   * Builds a rootfs tarball in the builder's VM and stages it on the gateway, which shares this host's filesystem.
   * The returned single-use token makes the VM driver boot the sandbox from it.
   * The gateway owns the staged copy and deletes it when it is not used within 30 minutes.
   * A tarball holds files only, so the variables of the image are returned separately.
   */
  private async buildRootfs(
    gateway: GatewayInfo,
    tag: string,
    from: string,
    addonImages: string[],
  ): Promise<SandboxImage> {
    const buildDirectory = await mkdtemp(join(tmpdir(), `${product.artifactName}-sandbox-image-`));
    try {
      const rootfsTar = join(buildDirectory, SandboxImageBuilder.ROOTFS_TAR_NAME);
      await this.openshellImageBuilder.buildImage(tag, {
        runtime: 'vm',
        from,
        addons: addonImages,
        vmOutput: rootfsTar,
        vmMemory: this.getVmMemory(),
      });
      const environment = await this.readEnvironment(`${rootfsTar}.config.json`);
      const { size } = await stat(rootfsTar);
      const client = await this.openshellSdkClientManager.getClient(gateway.name);
      const staging = await client.raw.beginRootfsTarStaging(
        {
          workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE,
          fileName: SandboxImageBuilder.ROOTFS_TAR_NAME,
          sizeBytes: BigInt(size),
        },
        { timeoutMs: GRPC_CALL_TIMEOUT_MS },
      );
      // a copy-on-write clone where the filesystem supports it, a plain copy otherwise
      await copyFile(rootfsTar, staging.uploadPath, constants.COPYFILE_FICLONE);
      return { driverConfig: { rootfs_tar_staging_token: staging.stagingToken }, environment };
    } finally {
      await rm(buildDirectory, { recursive: true, force: true });
    }
  }

  /**
   * Half of the memory of this computer, within limits, in MiB. The 4 GiB the builder uses by default are not enough
   * for a few addons: it stores a full copy of the image for each layer.
   */
  private getVmMemory(): number {
    const half = Math.floor(totalmem() / 2 / 1024 / 1024);
    return Math.min(Math.max(half, SandboxImageBuilder.MIN_VM_MEMORY_MIB), SandboxImageBuilder.MAX_VM_MEMORY_MIB);
  }

  /** Reads the `NAME=value` entries of an OCI image configuration file, skipping the ones without a name. */
  private async readEnvironment(configPath: string): Promise<Record<string, string>> {
    const { config } = SandboxImageBuilder.IMAGE_CONFIG_SCHEMA.parse(JSON.parse(await readFile(configPath, 'utf-8')));
    return Object.fromEntries(
      (config?.Env ?? [])
        .map(entry => {
          const [name = '', ...value] = entry.split('=');
          return [name, value.join('=')];
        })
        .filter(([name]) => name),
    );
  }
}
