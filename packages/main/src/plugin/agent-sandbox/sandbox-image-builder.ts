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
import { arch, tmpdir } from 'node:os';
import { join } from 'node:path';

import { inject, injectable } from 'inversify';
import z from 'zod';

import { GRPC_CALL_TIMEOUT_MS } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { type BuildImageRuntime, OpenshellImageBuilder } from '/@/plugin/openshell-cli/openshell-image-builder.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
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
  private static readonly ROOTFS_TAR_NAME = 'rootfs.tar';
  /** The part read from the OCI image configuration that the builder writes next to a rootfs tarball. */
  private static readonly IMAGE_CONFIG_SCHEMA = z.object({
    config: z.object({ Env: z.array(z.string()).nullish() }).nullish(),
  });

  constructor(
    @inject(OpenshellImageBuilder)
    private readonly openshellImageBuilder: OpenshellImageBuilder,
    @inject(OpenshellSdkClientManager)
    private readonly openshellSdkClientManager: OpenshellSdkClientManager,
  ) {}

  /**
   * Returns undefined when nothing is built because the gateway cannot use an image built on this host.
   *
   * @param from the image to add the addons to
   * @param addonImages the addons to apply, in order
   */
  async build(gateway: GatewayInfo, from: string, addonImages: string[]): Promise<SandboxImage | undefined> {
    const runtime = this.getRuntime(gateway);
    if (!runtime) {
      return undefined;
    }

    const tag = this.getTag(from, addonImages);
    if (runtime === 'vm') {
      return this.buildRootfs(gateway, tag, from, addonImages);
    }
    await this.openshellImageBuilder.buildImage(tag, {
      runtime,
      from,
      addons: addonImages,
    });
    return { image: tag };
  }

  /**
   * The build backend for a gateway running on this host: its own container engine, or the builder's VM for
   * the VM driver, which the builder supports on macOS on Apple Silicon only. Docker gateways are not built for yet.
   */
  private getRuntime(gateway: GatewayInfo): BuildImageRuntime | undefined {
    if (gateway.type !== 'local' || gateway.is_remote) {
      return undefined;
    }
    if (gateway.driver === 'podman') {
      return 'podman';
    }
    if (gateway.driver === 'vm' && isMac() && arch() === 'arm64') {
      return 'vm';
    }
    return undefined;
  }

  /**
   * One tag for each base and ordered list of addons. It names the image, it does not skip the build: the builder
   * runs each time and resolves the references again, so an unchanged image only costs the engine's layer cache.
   */
  private getTag(from: string, addonImages: string[]): string {
    const digest = createHash('sha256')
      .update(JSON.stringify([from, ...addonImages]))
      .digest('hex');
    return `${SandboxImageBuilder.BUILT_IMAGE_REPOSITORY}:${digest.slice(0, 16)}`;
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
