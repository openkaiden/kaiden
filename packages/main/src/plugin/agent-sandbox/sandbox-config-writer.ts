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

import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { components as workspaceComponents } from '@openkaiden/workspace-configuration';
import { inject, injectable } from 'inversify';

import { HostPresetRegistry } from '/@/plugin/agent-sandbox/host-preset-registry.js';
import type { WorkspaceRequirements } from '/@/plugin/mcp/package/mcp-spawner.js';
import { mcpSpawnerFactoryRegistry } from '/@/plugin/mcp/package/mcp-spawner-factory-registry.js';
import type { AgentSandboxCreateOptions } from '/@api/agent-sandbox-info.js';

export type WorkspaceConfiguration = workspaceComponents['schemas']['WorkspaceConfiguration'];

@injectable()
export class SandboxConfigWriter {
  private static readonly CONFIG_FILE = 'sandbox.json';
  // previous name: still read, and removed on the next save
  private static readonly LEGACY_CONFIG_FILE = 'workspace.json';
  private static readonly CONFIG_FILES = [SandboxConfigWriter.CONFIG_FILE, SandboxConfigWriter.LEGACY_CONFIG_FILE];

  constructor(
    @inject(HostPresetRegistry)
    private readonly hostPresetRegistry: HostPresetRegistry,
  ) {}

  async writeWorkspaceConfig(
    options: AgentSandboxCreateOptions,
    overrideConfigDir?: string,
  ): Promise<WorkspaceConfiguration> {
    const mcpServers = options.mcp?.servers;
    const mcpCommands = options.mcp?.commands;
    const hasSkills = !!options.skills?.length;
    const hasMcp = !!mcpServers?.length || !!mcpCommands?.length;
    const hasWsConfig = !!options.sandboxConfiguration;
    const hasMounts = !!options.mounts?.length;

    if (!overrideConfigDir && !options.sourcePath) {
      throw new Error('writeWorkspaceConfig requires either options.sourcePath or overrideConfigDir');
    }
    const configDir = overrideConfigDir ?? join(options.sourcePath!, '.kaiden');
    await mkdir(configDir, { recursive: true });

    const existing = await this.readConfig(configDir);

    if (hasWsConfig) {
      const wc = options.sandboxConfiguration!;
      if (wc.environment?.length) {
        const merged = [...(existing.environment ?? []), ...wc.environment];
        const seen = new Set<string>();
        existing.environment = merged.filter(e => {
          if (seen.has(e.name)) return false;
          seen.add(e.name);
          return true;
        });
      }
      if (wc.mounts?.length) {
        const merged = [...(existing.mounts ?? []), ...wc.mounts];
        const seen = new Set<string>();
        existing.mounts = merged.filter(m => {
          const key = `${m.host}::${m.target}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
    }

    if (options.description !== undefined) {
      existing.description = options.description;
    }

    if (options.image !== undefined) {
      existing.image = options.image;
    } else {
      delete existing.image;
    }

    if (hasSkills) {
      existing.skills = options.skills;
    }
    if (options.network !== undefined) {
      existing.network = options.network;
    }
    if (options.hostPresets?.length && existing.network?.mode !== 'allow') {
      const presetHosts = this.hostPresetRegistry.getHostnames(options.hostPresets);
      existing.network = {
        ...existing.network,
        mode: 'deny',
        hosts: [...new Set([...(existing.network?.hosts ?? []), ...presetHosts])],
      };
    }

    const wsConfigSecrets = options.sandboxConfiguration?.secrets ?? [];
    const explicitSecrets = options.secrets ?? [];
    if (explicitSecrets.length > 0 || wsConfigSecrets.length > 0) {
      const mergedSecrets = [...new Set([...explicitSecrets, ...wsConfigSecrets])];
      existing.secrets = mergedSecrets;
    }

    if (hasMounts) {
      existing.mounts = options.mounts;
    }

    if (hasMcp) {
      const reqsByCommand = new Map<string, WorkspaceRequirements | undefined>();
      for (const c of mcpCommands ?? []) {
        if (!reqsByCommand.has(c.command)) {
          reqsByCommand.set(c.command, mcpSpawnerFactoryRegistry.getByCommand(c.command)?.getWorkspaceRequirements());
        }
      }

      const mcp: WorkspaceConfiguration['mcp'] = {};
      if (mcpServers?.length) {
        mcp.servers = mcpServers.map(s => ({
          name: s.name,
          url: s.url,
          ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
        }));
      }
      if (mcpCommands?.length) {
        mcp.commands = mcpCommands.map(c => {
          const reqs = reqsByCommand.get(c.command);
          const env = { ...reqs?.env, ...c.env };
          return {
            name: c.name,
            command: c.command,
            ...(c.args?.length ? { args: c.args } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
          };
        });
      }
      existing.mcp = mcp;

      const requiredHosts: string[] = [];
      for (const [, reqs] of reqsByCommand) {
        if (!reqs) continue;
        for (const [key, value] of Object.entries(reqs.features)) {
          existing.features = {
            ...existing.features,
            [key]: existing.features?.[key] ?? value,
          };
        }
        if (reqs.ensureFeatures) {
          await reqs.ensureFeatures(configDir);
        }
        requiredHosts.push(...reqs.hosts);
      }

      const network = existing.network;
      const hosts = network?.hosts;
      if (requiredHosts.length > 0 && network?.mode === 'deny' && Array.isArray(hosts)) {
        const missingHosts = requiredHosts.filter(h => !hosts.includes(h));
        if (missingHosts.length > 0) {
          existing.network = {
            ...network,
            mode: 'deny',
            hosts: [...hosts, ...missingHosts],
          };
        }
      }
    }

    const configPath = await this.save(configDir, existing);
    console.log(`[KdnCli] wrote ${SandboxConfigWriter.CONFIG_FILE} to ${configPath}`);
    return existing;
  }

  async updateWorkspaceConfig(configurationPath: string, update: Partial<WorkspaceConfiguration>): Promise<void> {
    const existing = await this.readConfig(configurationPath);
    await this.save(configurationPath, { ...existing, ...update });
  }

  /** Reads `sandbox.json`, falling back to the legacy `workspace.json`; `{}` when neither exists. */
  async readConfig(configDir: string): Promise<WorkspaceConfiguration> {
    // sandbox.json is read again last: a concurrent save may have migrated the legacy file meanwhile
    for (const file of [...SandboxConfigWriter.CONFIG_FILES, SandboxConfigWriter.CONFIG_FILE]) {
      try {
        const content = await readFile(join(configDir, file), 'utf-8');
        return JSON.parse(content) as WorkspaceConfiguration;
      } catch (err: unknown) {
        if (!this.isNotFound(err)) {
          throw err;
        }
      }
    }
    return {};
  }

  async configExists(configDir: string): Promise<boolean> {
    for (const file of SandboxConfigWriter.CONFIG_FILES) {
      try {
        await access(join(configDir, file));
        return true;
      } catch (err: unknown) {
        if (!this.isNotFound(err)) {
          console.trace(`cannot access ${file} in ${configDir}`, err);
          return false;
        }
      }
    }
    return false;
  }

  /** Moves the configuration aside, so that a new one can be written. On failure, the configuration is left in place. */
  async backupConfig(configDir: string): Promise<void> {
    if (!(await this.configExists(configDir))) {
      // a backup left by an earlier creation is then the only copy of the configuration: keep it
      return;
    }
    // otherwise it is outdated, and must not be restored later
    await this.deleteBackup(configDir);
    try {
      for (const file of SandboxConfigWriter.CONFIG_FILES) {
        await this.renameIfExists(join(configDir, file), this.getBackupPath(configDir, file));
      }
    } catch (err: unknown) {
      await this.undoBackup(configDir);
      throw err;
    }
  }

  /** Moves back the files already set aside. Unlike {@link restoreConfig}, never deletes a file still in place. */
  private async undoBackup(configDir: string): Promise<void> {
    try {
      for (const file of SandboxConfigWriter.CONFIG_FILES) {
        await this.renameIfExists(this.getBackupPath(configDir, file), join(configDir, file));
      }
    } catch (err: unknown) {
      console.error(`[SandboxConfigWriter] unable to undo the backup of the configuration in ${configDir}`, err);
    }
  }

  /** Replaces the configuration written since {@link backupConfig} with the previous one, if there was one. */
  async restoreConfig(configDir: string): Promise<void> {
    for (const file of SandboxConfigWriter.CONFIG_FILES) {
      await rm(join(configDir, file), { force: true });
      await this.renameIfExists(this.getBackupPath(configDir, file), join(configDir, file));
    }
  }

  async deleteBackup(configDir: string): Promise<void> {
    for (const path of this.getBackupPaths(configDir)) {
      await rm(path, { force: true });
    }
  }

  getBackupPaths(configDir: string): string[] {
    return SandboxConfigWriter.CONFIG_FILES.map(file => this.getBackupPath(configDir, file));
  }

  private getBackupPath(configDir: string, file: string): string {
    return join(configDir, `${file}.bak`);
  }

  private async renameIfExists(from: string, to: string): Promise<void> {
    try {
      await rename(from, to);
    } catch (err: unknown) {
      if (!this.isNotFound(err)) {
        throw err;
      }
    }
  }

  private isNotFound(err: unknown): boolean {
    return err instanceof Error && 'code' in err && err.code === 'ENOENT';
  }

  /** Writes `sandbox.json` and removes the legacy `workspace.json` so the two never coexist. */
  private async save(configDir: string, config: WorkspaceConfiguration): Promise<string> {
    const configPath = join(configDir, SandboxConfigWriter.CONFIG_FILE);
    const legacyPath = join(configDir, SandboxConfigWriter.LEGACY_CONFIG_FILE);
    await this.migrateLegacyFile(configPath, legacyPath);
    // overwriting an existing file keeps its permissions
    await writeFile(configPath, JSON.stringify(config, undefined, 2) + '\n', 'utf-8');
    await rm(legacyPath, { force: true });
    return configPath;
  }

  /**
   * When only the legacy file exists, copies it to `sandbox.json` so the new file keeps its permissions.
   * The legacy file itself stays until `sandbox.json` is written.
   */
  private async migrateLegacyFile(configPath: string, legacyPath: string): Promise<void> {
    try {
      await access(configPath);
      return;
    } catch (err: unknown) {
      if (!this.isNotFound(err)) {
        throw err;
      }
    }
    try {
      await copyFile(legacyPath, configPath);
    } catch (err: unknown) {
      if (!this.isNotFound(err)) {
        throw err;
      }
    }
  }
}
