/**********************************************************************
 * Copyright (C) 2023-2025 Red Hat, Inc.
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

export const Directories = Symbol.for('Directories');
export interface Directories {
  getConfigurationDirectory(): string;
  getPluginsDirectory(): string;
  getPluginsScanDirectory(): string;
  getExtensionsStorageDirectory(): string;
  getContributionStorageDir(): string;
  getSafeStorageDirectory(): string;
  getDataDirectory(): string;
  getManagedDefaultsDirectory(): string;
  getSkillsDirectory(): string;
  getWorkspaceProjectsDirectory(): string;
  getSemanticRoutersDirectory(): string;
  getAgentWorkspacesConfigDirectory(): string;
  getAcpSessionsDirectory(): string;
  /**
   * A short folder for state that holds Unix sockets, whose paths are limited to about 104 bytes.
   * It is `~/.local/state/<product>` under the home folder, including under Flatpak, where
   * `XDG_STATE_HOME` and the data folder are under the long `~/.var/app/<app id>`
   * (Kaiden can write it there because the Flatpak build has `--filesystem=home`). Not used on Windows,
   * which has no such sockets.
   */
  getStateDirectory(): string;
}
