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

import type { ExtensionContext } from '@openkaiden/api';
import { inject, injectable } from 'inversify';

import { ExtensionContextSymbol } from '/@/inject/symbol';

@injectable()
export class AdmissionHookHelper {
  private static readonly ADMISSION_HOOK_BINARY = 'openshell-admission-hook';
  private static readonly TAR_BLOCK_SIZE = 512;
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
    const padding =
      (AdmissionHookHelper.TAR_BLOCK_SIZE - (binary.length % AdmissionHookHelper.TAR_BLOCK_SIZE)) %
      AdmissionHookHelper.TAR_BLOCK_SIZE;
    return Buffer.concat([
      this.createTarHeader(`${dir}/`, '5', 0),
      this.createTarHeader(posix.join(dir, AdmissionHookHelper.ADMISSION_HOOK_BINARY), '0', binary.length),
      binary,
      Buffer.alloc(padding),
      // the archive ends with two empty blocks
      Buffer.alloc(2 * AdmissionHookHelper.TAR_BLOCK_SIZE),
    ]);
  }

  /**
   * Header of a ustar entry owned by root, for a regular file (type '0') or a folder (type '5').
   */
  private createTarHeader(name: string, type: '0' | '5', size: number): Buffer {
    const header = Buffer.alloc(AdmissionHookHelper.TAR_BLOCK_SIZE);
    header.write(name, 0, 100, 'utf-8');
    header.write(this.toTarNumber(AdmissionHookHelper.EXECUTABLE_MODE, 8), 100);
    // uid and gid
    header.write(this.toTarNumber(0, 8), 108);
    header.write(this.toTarNumber(0, 8), 116);
    header.write(this.toTarNumber(size, 12), 124);
    header.write(this.toTarNumber(Math.floor(Date.now() / 1000), 12), 136);
    header.write(type, 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    // The checksum is computed with its own field filled with spaces
    header.fill(' ', 148, 156);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
    return header;
  }

  /**
   * Octal number of a tar header field, ended by a NUL byte.
   */
  private toTarNumber(value: number, fieldLength: number): string {
    return `${value.toString(8).padStart(fieldLength - 1, '0')}\0`;
  }
}
