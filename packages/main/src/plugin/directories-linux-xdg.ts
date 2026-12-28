/**********************************************************************
 * Copyright (C) 2025 Red Hat, Inc.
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

import * as os from 'node:os';
import * as path from 'node:path';

import { injectable } from 'inversify';

import product from '/@product.json' with { type: 'json' };

import type { Directories } from './directories.js';

/**
 * Directory provider that follows XDG Base Directory Specification for Linux
 * This implementation separates configuration and data directories according to XDG standards
 */
@injectable()
export class LinuxXDGDirectories implements Directories {
  private readonly configurationDirectory: string;
  private readonly dataDirectory: string;
  private readonly pluginsDirectory: string;
  private readonly pluginsScanDirectory: string;
  private readonly extensionsStorageDirectory: string;
  private readonly contributionStorageDirectory: string;
  private readonly safeStorageDirectory: string;
  private readonly skillsDirectory: string;
  private readonly sandboxTemplatesDirectory: string;
  private readonly semanticRoutersDirectory: string;
  private readonly agentWorkspacesConfigDirectory: string;
  private readonly acpSessionsDirectory: string;
  private readonly stateDirectory: string;

  constructor() {
    // XDG_CONFIG_HOME: user-specific configuration files
    // biome-ignore lint/complexity/useLiteralKeys: XDG_CONFIG_HOME comes from an index signature
    const xdgConfigHome = process.env['XDG_CONFIG_HOME'] ?? path.resolve(os.homedir(), '.config');
    this.configurationDirectory = path.resolve(xdgConfigHome, product.paths.config);

    // XDG_DATA_HOME: user-specific data files (plugins, extensions data)
    // biome-ignore lint/complexity/useLiteralKeys: XDG_DATA_HOME comes from an index signature
    const xdgDataHome = process.env['XDG_DATA_HOME'] ?? path.resolve(os.homedir(), '.local', 'share');
    this.dataDirectory = path.resolve(xdgDataHome, product.paths.config);

    // All data-related directories go under dataDirectory
    this.pluginsDirectory = path.resolve(this.dataDirectory, 'plugins');
    this.pluginsScanDirectory = path.resolve(this.dataDirectory, 'plugins-scanning');
    this.extensionsStorageDirectory = path.resolve(this.dataDirectory, 'extensions-storage');
    this.contributionStorageDirectory = path.resolve(this.dataDirectory, 'contributions');
    this.safeStorageDirectory = path.resolve(this.dataDirectory, 'safe-storage');
    this.skillsDirectory = path.resolve(this.dataDirectory, 'skills');
    // folder keeps its former name so that existing templates are still found
    this.sandboxTemplatesDirectory = path.resolve(this.dataDirectory, 'workspace-projects');
    this.semanticRoutersDirectory = path.resolve(this.dataDirectory, 'semantic-routers');
    this.agentWorkspacesConfigDirectory = path.resolve(this.dataDirectory, 'agent-workspaces');
    this.acpSessionsDirectory = path.resolve(this.dataDirectory, 'acp-sessions');
    // Not XDG_STATE_HOME: under Flatpak it is under the long ~/.var/app/<app id>, and this folder holds
    // Unix sockets, whose paths are limited (see Directories.getStateDirectory).
    this.stateDirectory = path.resolve(os.homedir(), '.local', 'state', product.paths.config);
  }

  getConfigurationDirectory(): string {
    return this.configurationDirectory;
  }

  getPluginsDirectory(): string {
    return this.pluginsDirectory;
  }

  getPluginsScanDirectory(): string {
    return this.pluginsScanDirectory;
  }

  getExtensionsStorageDirectory(): string {
    return this.extensionsStorageDirectory;
  }

  getContributionStorageDir(): string {
    return this.contributionStorageDirectory;
  }

  getSafeStorageDirectory(): string {
    return this.safeStorageDirectory;
  }

  getDataDirectory(): string {
    return this.dataDirectory;
  }

  getManagedDefaultsDirectory(): string {
    // biome-ignore lint/complexity/useLiteralKeys: FLATPAK_ID comes from an index signature
    if (process.env['FLATPAK_ID']) {
      return product.paths.managed.flatpak;
    }
    return product.paths.managed.linux;
  }

  getSkillsDirectory(): string {
    return this.skillsDirectory;
  }

  getSandboxTemplatesDirectory(): string {
    return this.sandboxTemplatesDirectory;
  }

  getSemanticRoutersDirectory(): string {
    return this.semanticRoutersDirectory;
  }

  getAgentWorkspacesConfigDirectory(): string {
    return this.agentWorkspacesConfigDirectory;
  }

  getAcpSessionsDirectory(): string {
    return this.acpSessionsDirectory;
  }

  getStateDirectory(): string {
    return this.stateDirectory;
  }
}
