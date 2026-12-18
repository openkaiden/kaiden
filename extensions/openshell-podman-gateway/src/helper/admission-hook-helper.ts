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
import { join, posix } from 'node:path';
import { buffer } from 'node:stream/consumers';

import type { ExtensionContext } from '@openkaiden/api';
import { inject, injectable } from 'inversify';
import { pack } from 'tar-stream';

import { ExtensionContextSymbol } from '/@/inject/symbol';

@injectable()
export class AdmissionHookHelper {
  private static readonly ADMISSION_HOOK_BINARY = 'openshell-admission-hook';
  // Owner, group and others can read and run the hook, only the owner can write it
  private static readonly EXECUTABLE_MODE = 0o755;

  @inject(ExtensionContextSymbol)
  private extensionContext!: ExtensionContext;

  getAdmissionHookBinary(): string {
    return AdmissionHookHelper.ADMISSION_HOOK_BINARY;
  }

  /**
   * Returns the folder holding the Linux openshell-admission-hook binary, or undefined if it is missing.
   * Packaged builds ship it in the openshell-admission-hook resources folder, development builds use the
   * assets folder populated by scripts/download.ts.
   */
  getHookDirectory(): string | undefined {
    let hookDir: string | undefined;
    if (import.meta.env.PROD) {
      // process.resourcesPath is only defined by Electron
      if ('resourcesPath' in process && typeof process.resourcesPath === 'string' && process.resourcesPath) {
        hookDir = join(process.resourcesPath, AdmissionHookHelper.ADMISSION_HOOK_BINARY);
      }
    } else {
      hookDir = join(this.extensionContext.extensionUri.fsPath, 'assets', `${process.platform}-${process.arch}`);
    }
    if (hookDir && existsSync(join(hookDir, AdmissionHookHelper.ADMISSION_HOOK_BINARY))) {
      return hookDir;
    }
    return undefined;
  }

  /**
   * Returns a tar archive holding the admission hook binary of hookDir in the containerDir folder, to be extracted
   * at the root of a container filesystem. The archive marks the folder and the binary executable: host folders shared
   * into Hyper-V machines (Plan 9) have no executable bit, so the binary can't be run from a bind mount there.
   */
  async createHookArchive(hookDir: string, containerDir: string): Promise<Buffer> {
    const binary = await readFile(join(hookDir, AdmissionHookHelper.ADMISSION_HOOK_BINARY));
    const dir = posix.relative('/', containerDir);
    const archive = pack();
    archive.entry({ name: `${dir}/`, type: 'directory', mode: AdmissionHookHelper.EXECUTABLE_MODE, uid: 0, gid: 0 });
    archive.entry(
      {
        name: posix.join(dir, AdmissionHookHelper.ADMISSION_HOOK_BINARY),
        type: 'file',
        mode: AdmissionHookHelper.EXECUTABLE_MODE,
        uid: 0,
        gid: 0,
      },
      binary,
    );
    archive.finalize();
    return buffer(archive);
  }
}
