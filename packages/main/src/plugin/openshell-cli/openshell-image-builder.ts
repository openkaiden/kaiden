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
 **********************************************************************/

import { inject, injectable } from 'inversify';

import { CliToolRegistry } from '/@/plugin/cli-tool-registry.js';
import { Exec } from '/@/plugin/util/exec.js';

/** Backend the image is built with. `container` is macOS only; `vm` is macOS on Apple Silicon only. */
export type BuildImageRuntime = 'podman' | 'docker' | 'container' | 'vm';

export interface BuildImageOptions {
  /** Backend to build the image with. */
  runtime: BuildImageRuntime;
  /** Project image to build from (name, tag, or digest). */
  from: string;
  /** OCI addon images copied into the built image, applied in order. */
  addons?: string[];
  /** Path of the rootfs tarball written by the `vm` runtime. Defaults to a name derived from the tag in `cwd`. */
  vmOutput?: string;
  /** Memory of the build VM in MiB, for the `vm` runtime. Defaults to the builder's own default (4096). */
  vmMemory?: number;
  /** Working directory for the process. */
  cwd?: string;
}

/**
 * Wrapper around the `openshell-build-image` CLI binary.
 *
 * Usage:
 *   openshell-build-image [OPTIONS] --runtime <RUNTIME> --from <IMAGE> <TAG>
 *
 * Options:
 *   --runtime <RUNTIME>     Backend to build the image with (podman, docker, container, vm)
 *   --from <IMAGE>          Project image to build from (name, tag, or digest)
 *   --addon <IMAGE>         OCI addon image to copy into the built image (repeatable, in order)
 *   --vm-output <FILE>      Path for the rootfs tarball produced by --runtime vm
 *   --vm-memory <MIB>       Memory given to the build VM of --runtime vm
 *   -v / -vv                Log verbosity
 */
@injectable()
export class OpenshellImageBuilder {
  constructor(
    @inject(Exec)
    private readonly exec: Exec,
    @inject(CliToolRegistry)
    private readonly cliToolRegistry: CliToolRegistry,
  ) {}

  getCliPath(): string {
    const tool = this.cliToolRegistry.getCliToolInfos().find(t => t.name === 'openshell-image-builder');
    if (tool?.path) {
      return tool.path;
    }
    return 'openshell-build-image';
  }

  async getVersion(): Promise<string> {
    const cliPath = this.getCliPath();
    try {
      const result = await this.exec.exec(cliPath, ['--version']);
      return result.stdout.trim();
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`openshell-build-image failed: ${cliPath} --version — ${detail}`);
      throw new Error(detail);
    }
  }

  async buildImage(tag: string, options: BuildImageOptions): Promise<void> {
    const args: string[] = ['--runtime', options.runtime, '--from', options.from];

    for (const addon of options.addons ?? []) {
      args.push('--addon', addon);
    }

    if (options.vmOutput) {
      args.push('--vm-output', options.vmOutput);
    }

    if (options.vmMemory) {
      args.push('--vm-memory', String(options.vmMemory));
    }

    args.push(tag);

    const cliPath = this.getCliPath();
    console.log(`Executing: ${cliPath} ${args.join(' ')}`);
    try {
      await this.exec.exec(cliPath, args, { cwd: options.cwd });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const stderr = err instanceof Error && 'stderr' in err && typeof err.stderr === 'string' ? err.stderr : '';
      console.error(`openshell-build-image failed: ${cliPath} ${args.join(' ')} — ${message}\n${stderr}`);
      // the reason is at the end of the output, after the build steps
      const reason = stderr
        .split('\n')
        .filter(line => line.trim())
        .slice(-2)
        .join('\n');
      throw new Error(reason ? `${message}: ${reason}` : message);
    }
  }
}
