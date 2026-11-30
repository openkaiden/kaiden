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

export interface SshRegistrationRequest {
  /** Whether the user ticked "Register as SSH Host" in the wizard. */
  requested: boolean;
  /** Name of the workspace, as created on the gateway. */
  name: string;
  /** Gateway the workspace was created on. */
  gateway: string;
}

/**
 * Alias under which a workspace is registered as a local SSH host, if it is.
 */
export async function findRegisteredSshHost(name: string, gateway: string): Promise<string | undefined> {
  return window.findSandboxSshHost(name, gateway);
}

/**
 * Registers a workspace as a local SSH host and returns the alias it can be
 * reached with. Failures are reported in a dialog and yield no alias, so the
 * caller can keep offering the action.
 */
export async function registerSshHost(name: string, gateway: string): Promise<string | undefined> {
  try {
    return await window.installSandboxSshConfig(name, gateway);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Failed to register workspace ${name} as an SSH host`, err);
    await window
      .showMessageBox({
        title: 'Agent Workspace',
        type: 'warning',
        message: `Registering workspace "${name}" as an SSH host failed: ${message}`,
        buttons: ['OK'],
      })
      .catch(console.error);
    return undefined;
  }
}

/**
 * Registers an existing workspace as a local SSH host when the wizard asked
 * for it. Failures are reported in a dialog: the workspace itself has been
 * created already, so the creation flow must not fail because of them.
 */
export async function registerSshHostIfRequested(request: SshRegistrationRequest): Promise<void> {
  if (!request.requested) {
    return;
  }
  try {
    await window.installSandboxSshConfig(request.name, request.gateway);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Failed to register workspace ${request.name} as an SSH host`, err);
    await window
      .showMessageBox({
        title: 'Agent Workspace',
        type: 'warning',
        message: `Workspace "${request.name}" was created, but registering it as an SSH host failed: ${message}`,
        buttons: ['OK'],
      })
      .catch(console.error);
  }
}
