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

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { WriteStream } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { access, mkdir, open, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { inject, injectable, preDestroy } from 'inversify';
import Mustache from 'mustache';
import { parse as parseToml } from 'smol-toml';
import z from 'zod';

import { CancellationTokenSource } from '/@/plugin/cancellation-token.js';
import { CliToolRegistry } from '/@/plugin/cli-tool-registry.js';
import { Directories } from '/@/plugin/directories.js';
import { Emitter } from '/@/plugin/events/emitter.js';
import { OpenshellGatewayManager } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { OpenShellRegistry } from '/@/plugin/openshell-registry.js';
import { NotificationRegistry } from '/@/plugin/tasks/notification-registry.js';
import { Exec } from '/@/plugin/util/exec.js';
import { getFreePort, isFreePort } from '/@/plugin/util/port.js';
import { isLinux, isMac, isWindows } from '/@/util.js';
import type { IAsyncDisposable } from '/@api/async-disposable.js';
import type { Event } from '/@api/event.js';
import {
  type CreateLocalGatewayOptions,
  GATEWAY_NAME_PATTERN,
  type GatewayInfo,
  KAIDEN_LOCAL_GATEWAY_NAME,
  type LocalGatewayDriver,
  type OpenshellGatewayStartOptions,
} from '/@api/openshell-gateway-info.js';

import gatewayConfigTemplate from './openshell-gateway.toml.template?raw';
import credentialStorageTemplate from './openshell-gateway-credential-storage.toml.template?raw';

const DEFAULT_PORT = 29670;
const DEFAULT_BIND_ADDRESS = '127.0.0.1';
const HEALTH_CHECK_INTERVAL_MS = 1000;
const MAX_HEALTH_CHECK_ATTEMPTS = 30;
const STOP_TIMEOUT_MS = 5000;
// A gateway killed before its graceful shutdown completes keeps its supervisor session ownership,
// so the next gateway rejects the sandbox supervisors until that ownership expires.
const GRACEFUL_STOP_TIMEOUT_MS = 60_000;
const SUPERVISOR_IMAGE_BASE = 'quay.io/ai-openshell/supervisor';
const GATEWAY_LOG_FILENAME = 'gateway.log';
const GATEWAY_PID_FILENAME = 'gateway.pid';
const GATEWAY_CONFIG_FILENAME = 'gateway.toml';
const VM_DRIVER_STATE_FOLDER = 'state';
const DEFAULT_GATEWAY_NAME = KAIDEN_LOCAL_GATEWAY_NAME;

const GatewayConfigSchema = z.object({
  openshell: z.object({
    drivers: z.record(
      z.string(),
      z.object({
        enable_bind_mounts: z.boolean().optional(),
        allow_driver_config: z.boolean().optional(),
        resource_admission: z.object({ enabled: z.boolean().optional() }).optional(),
      }),
    ),
  }),
});

export interface DeleteGatewayResult {
  /** True when the gateway was Kaiden's own and its local files were removed, false when only its registration was. */
  ownedByKaiden: boolean;
}

interface GatewayBookkeeping {
  process?: ChildProcess;
  logStream?: WriteStream;
  port: number;
  bindAddress: string;
  migrationRetryInProgress?: boolean;
  startups: Map<AbortController, Promise<void>>;
  shutdown?: Promise<void>;
  // onWillStartGateway fired and onDidStopGateway not yet.
  started?: boolean;
}

/**
 * Manages the `openshell-gateway` server binary lifecycle.
 *
 * On {@link init}, discovers existing gateways via the CLI. If a healthy
 * gateway is found it is selected. Otherwise, auto-starts a new local
 * gateway by spawning the `openshell-gateway` binary, waiting for it to
 * become healthy, and registering it with the CLI.
 */
@injectable()
export class OpenshellGateway implements IAsyncDisposable {
  protected static readonly WILL_START_TIMEOUT_MS = 60_000;
  /**
   * The credential store key's former default location, under the XDG_STATE_HOME Kaiden used to set for
   * every gateway (<storage>/state). The key stays there so existing gateways keep it.
   */
  private static readonly CREDENTIAL_KEY_PATH_SEGMENTS = [
    'state',
    'openshell',
    'gateway',
    'credentials',
    'key-encryption-key.bin',
  ];
  /** The `[openshell.gateway.credential_storage]` settings of gateway.toml that say where the key comes from. */
  private static readonly CREDENTIAL_STORAGE_SCHEMA = z.object({
    key_encryption_key_path: z.string().optional(),
    key_encryption_key_env: z.string().optional(),
  });
  private static readonly CREDENTIAL_STORAGE_CONFIG_SCHEMA = z.object({
    openshell: z
      .object({
        gateway: z.object({ credential_storage: OpenshellGateway.CREDENTIAL_STORAGE_SCHEMA.optional() }).optional(),
      })
      .optional(),
  });

  readonly #defaultGatewayBookkeeping: GatewayBookkeeping = {
    startups: new Map(),
    port: DEFAULT_PORT,
    bindAddress: DEFAULT_BIND_ADDRESS,
  };
  // Records live for this OpenshellGateway instance's lifetime, including after failed starts.
  // Process cleanup clears only the handle; registrations are owned by OpenshellGatewayManager.
  readonly #gatewayBookkeeping = new Map<string, GatewayBookkeeping>([
    [DEFAULT_GATEWAY_NAME, this.#defaultGatewayBookkeeping],
  ]);

  #disposed = false;
  // Gateways being deleted; starting or creating one is rejected so it cannot outlive the delete.
  readonly #deletingGateways = new Set<string>();
  // Deletes started per gateway, so a start that awaited across a whole delete can tell it happened.
  readonly #gatewayDeleteCounts = new Map<string, number>();

  private getOrCreateGatewayBookkeeping(name: string): GatewayBookkeeping {
    let gateway = this.#gatewayBookkeeping.get(name);
    if (!gateway) {
      gateway = {
        startups: new Map(),
        port: DEFAULT_PORT,
        bindAddress: DEFAULT_BIND_ADDRESS,
      };
      this.#gatewayBookkeeping.set(name, gateway);
    }
    return gateway;
  }

  private readonly _onDidGatewayStart = new Emitter<void>();
  readonly onDidGatewayStart: Event<void> = this._onDidGatewayStart.event;

  private readonly _onDidGatewayInitFailed = new Emitter<string>();
  readonly onDidGatewayInitFailed: Event<string> = this._onDidGatewayInitFailed.event;

  constructor(
    @inject(CliToolRegistry)
    private readonly cliToolRegistry: CliToolRegistry,
    @inject(OpenshellGatewayManager)
    private readonly gatewayManager: OpenshellGatewayManager,
    @inject(Directories)
    private readonly directories: Directories,
    @inject(Exec)
    private readonly exec: Exec,
    @inject(NotificationRegistry)
    private readonly notificationRegistry: NotificationRegistry,
    @inject(OpenShellRegistry)
    private readonly openShellRegistry: OpenShellRegistry,
  ) {}

  async init(): Promise<void> {
    const reservedPorts = new Set<number>();
    try {
      const gateways = await this.gatewayManager.listGateways();
      const localGateways = gateways.filter(
        gw => !gw.metadata.is_remote || this.isLocalEndpoint(gw.metadata.gateway_endpoint),
      );
      // Keep known reservations even if active-gateway lookup or later discovery fails.
      for (const gw of localGateways) {
        if (gw.metadata.name === DEFAULT_GATEWAY_NAME) continue;
        const port = this.getEndpointPort(gw.metadata.gateway_endpoint);
        if (port !== undefined) reservedPorts.add(port);
      }
      const activeGatewayName = await this.gatewayManager.getActiveGateway();
      await Promise.all(
        localGateways.map(async gw => {
          if ((await this.isCreatedGateway(gw.metadata.name)) && !(await this.isGatewayHealthy(gw.metadata.name))) {
            try {
              await this.startCreatedGateway(gw.metadata.name, gw.metadata.gateway_endpoint);
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              console.warn(`[openshell-gateway] failed to start created gateway "${gw.metadata.name}": ${message}`);
            }
          }
        }),
      );
      if (localGateways.length > 0) {
        // When an unmanaged gateway runs on the kaiden-local default port, try it first
        // so we select the user's gateway instead of the auto-registered one.
        const kaidenLocal = localGateways.find(gw => gw.metadata.name === DEFAULT_GATEWAY_NAME);
        const kaidenLocalPort = kaidenLocal ? this.getEndpointPort(kaidenLocal.metadata.gateway_endpoint) : undefined;
        const hasSamePortDuplicate =
          kaidenLocalPort !== undefined &&
          localGateways.some(
            gw =>
              gw.metadata.name !== DEFAULT_GATEWAY_NAME &&
              this.getEndpointPort(gw.metadata.gateway_endpoint) === kaidenLocalPort,
          );
        const ordered = hasSamePortDuplicate
          ? [...localGateways].sort((a, b) => {
              const rank = (gw: typeof kaidenLocal): number =>
                gw!.metadata.name !== DEFAULT_GATEWAY_NAME &&
                this.getEndpointPort(gw!.metadata.gateway_endpoint) === kaidenLocalPort
                  ? 0
                  : gw!.metadata.name === DEFAULT_GATEWAY_NAME
                    ? 2
                    : 1;
              return rank(a) - rank(b);
            })
          : localGateways;
        for (const gw of ordered) {
          if (await this.isGatewayHealthy(gw.metadata.name)) {
            if (activeGatewayName !== gw.metadata.name) {
              await this.gatewayManager.setActiveGateway(gw.metadata.name);
            }
            // Remove the redundant kaiden-local registration when another gateway on the
            // same port is healthy, otherwise all operations would target kaiden-local.
            if (
              gw.metadata.name !== DEFAULT_GATEWAY_NAME &&
              kaidenLocal &&
              kaidenLocalPort === this.getEndpointPort(gw.metadata.gateway_endpoint)
            ) {
              await this.gatewayManager.removeGateway(DEFAULT_GATEWAY_NAME).catch(() => {});
            }
            // Remove stale gateways sharing kaiden-local's port when kaiden-local
            // is the healthy one — symmetric with the kaiden-local removal above.
            if (gw.metadata.name === DEFAULT_GATEWAY_NAME && hasSamePortDuplicate) {
              for (const stale of localGateways) {
                if (
                  stale.metadata.name !== DEFAULT_GATEWAY_NAME &&
                  this.getEndpointPort(stale.metadata.gateway_endpoint) === kaidenLocalPort
                ) {
                  await this.gatewayManager.removeGateway(stale.metadata.name).catch(() => {});
                }
              }
            }
            console.log(`[openshell-gateway] gateway detected (${gw.metadata.gateway_endpoint}) and is healthy`);
            this._onDidGatewayStart.fire();
            return;
          }
        }
        console.warn('[openshell-gateway] local gateway(s) defined but none reachable');
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[openshell-gateway] failed to discover gateways: ${message}`);
    }
    if (this.#disposed) return;

    if (isWindows()) {
      console.log('[openshell-gateway] no existing gateways found, skipping local gateway auto-start on Windows');
      return;
    }

    const binaryPath = this.getGatewayBinaryPath();
    if (!binaryPath) {
      console.warn('[openshell-gateway] no existing gateways and binary not registered, skipping auto-start');
      return;
    }

    // Register on default port first, then check health. If the gateway is
    // unreachable the registration is removed before proceeding to auto-start.
    try {
      await this.registerGateway();
      if (await this.isGatewayHealthy(DEFAULT_GATEWAY_NAME)) {
        console.log('[openshell-gateway] found healthy gateway on default port, registering');
        await this.removeSamePortGateways(this.#defaultGatewayBookkeeping.port);
        this._onDidGatewayStart.fire();
        return;
      }
    } catch {
      // Registration or health check failed, fall through to auto-start
    }

    console.log('[openshell-gateway] no existing gateways found, auto-starting local gateway');
    try {
      const pid = await this.readAndValidatePid(DEFAULT_GATEWAY_NAME);
      if (pid !== undefined) {
        // A kaiden-local process from a previous session may still be shutting down. Keep its registration so
        // the gateway banner reports the conflict and the gateway can be started once that process has exited.
        const message = `A process recorded for ${DEFAULT_GATEWAY_NAME} is still alive (PID ${pid}).`;
        console.warn(`[openshell-gateway] auto-start skipped: ${message}`);
        this._onDidGatewayInitFailed.fire(message);
        return;
      }
      await this.gatewayManager.removeGateway(DEFAULT_GATEWAY_NAME).catch((err: unknown) => {
        console.warn(`[openshell-gateway] failed to remove the stale ${DEFAULT_GATEWAY_NAME} registration:`, err);
      });
      const port = await this.allocateDefaultGatewayPort(reservedPorts);
      await this.start({ port });
      // Preserve default-port deduplication without deleting registrations on fallback ports.
      if (this.#defaultGatewayBookkeeping.port === DEFAULT_PORT) {
        await this.removeSamePortGateways(this.#defaultGatewayBookkeeping.port);
      }
      this._onDidGatewayStart.fire();
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        console.log(`[openshell-gateway] auto-start cancelled: ${err.message}`);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[openshell-gateway] auto-start failed: ${message}`);
      this._onDidGatewayInitFailed.fire(message);
      this.notificationRegistry.addNotification({
        title: 'OpenShell Gateway failed to start',
        body: message,
        extensionId: 'core',
        type: 'error',
        highlight: true,
        silent: false,
      });
    }
  }

  private async allocateDefaultGatewayPort(reservedPorts: Set<number>): Promise<number> {
    let port = await getFreePort(DEFAULT_PORT);
    // The default port keeps its existing adoption and stale-registration cleanup behavior.
    while (port !== DEFAULT_PORT && reservedPorts.has(port)) {
      if (port === 65_535) {
        throw new Error('Unable to find an available gateway port: remaining ports are busy or reserved.');
      }
      port = await getFreePort(port + 1);
    }
    if (port !== DEFAULT_PORT) {
      console.log(`[openshell-gateway] default port ${DEFAULT_PORT} unavailable, using ${port}`);
    }
    return port;
  }

  private async isGatewayHealthy(gatewayName: string): Promise<boolean> {
    try {
      const result = await this.gatewayManager.health(gatewayName);
      return result.status !== 'unhealthy';
    } catch {
      return false;
    }
  }

  /**
   * Removes local gateway registrations (other than kaiden-local) that share
   * the given port. This prevents duplicate workspace listings when a stale
   * gateway registration points to the same port that kaiden-local now owns.
   */
  private async removeSamePortGateways(port: number): Promise<void> {
    try {
      const gateways = await this.gatewayManager.listGateways();
      for (const gw of gateways) {
        if (
          gw.metadata.name !== DEFAULT_GATEWAY_NAME &&
          (!gw.metadata.is_remote || this.isLocalEndpoint(gw.metadata.gateway_endpoint)) &&
          this.getEndpointPort(gw.metadata.gateway_endpoint) === port
        ) {
          await this.gatewayManager.removeGateway(gw.metadata.name).catch(() => {});
          console.log(`[openshell-gateway] removed stale gateway "${gw.metadata.name}" on port ${port}`);
        }
      }
    } catch {
      // Best-effort cleanup — the gateway state manager will surface any
      // remaining duplicates on its next refresh cycle.
    }
  }

  private getEndpointPort(endpoint: string): number | undefined {
    try {
      const port = new URL(endpoint).port;
      return port ? Number(port) : undefined;
    } catch {
      return undefined;
    }
  }

  private isLocalEndpoint(endpoint: string): boolean {
    try {
      const url = new URL(endpoint);
      // url.hostname for IPv6 addresses includes brackets, e.g. "[::1]" — strip them before comparing
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      return ['127.0.0.1', 'localhost', '::1', '0.0.0.0'].includes(hostname);
    } catch {
      return false;
    }
  }

  getGatewayBinaryPath(): string | undefined {
    const tool = this.cliToolRegistry.getCliToolInfos().find(t => t.name === 'openshell-gateway');
    return tool?.path;
  }

  async createLocalGateway(options: CreateLocalGatewayOptions): Promise<void> {
    const name = options.name.trim();
    this.validateGatewayName(name, false);
    if (this.#deletingGateways.has(name)) {
      throw new Error(`Gateway "${name}" is being deleted`);
    }
    const driver = options.driver ?? this.getDefaultLocalGatewayDriver();
    // Validated before the startup so an invalid gateway fires no lifecycle event.
    const { port, bindAddress } = await this.validateLocalGateway(name, options);
    const gateway = this.getOrCreateGatewayBookkeeping(name);
    await this.runGatewayStartup(name, gateway, signal =>
      this.createContainerGateway(name, port, bindAddress, driver, signal),
    );
  }

  private async validateLocalGateway(
    name: string,
    options: CreateLocalGatewayOptions,
  ): Promise<{ port: number; bindAddress: string }> {
    const port = options.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
      throw new Error('Port must be an integer between 1024 and 65535');
    }
    const bindAddress = options.bindAddress.trim();
    if (bindAddress !== DEFAULT_BIND_ADDRESS) {
      throw new Error(`Local gateways must bind to ${DEFAULT_BIND_ADDRESS}`);
    }
    const gateways = await this.gatewayManager.listGateways();
    if (gateways.some(gw => gw.metadata.name === name)) {
      throw new Error(`A gateway named "${name}" is already registered`);
    }
    // A stopped gateway frees its port at the OS level but keeps its registration.
    const portOwner = gateways.find(
      gw =>
        (!gw.metadata.is_remote || this.isLocalEndpoint(gw.metadata.gateway_endpoint)) &&
        this.getEndpointPort(gw.metadata.gateway_endpoint) === port,
    );
    if (portOwner) {
      throw new Error(`Port ${port} is already assigned to gateway "${portOwner.metadata.name}"`);
    }
    await isFreePort(port);
    return { port, bindAddress };
  }

  private async createContainerGateway(
    name: string,
    port: number,
    bindAddress: string,
    driver: LocalGatewayDriver,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const binaryPath = this.getGatewayBinaryPath();
    if (!binaryPath) {
      throw new Error('openshell-gateway binary not registered in CLI tool registry');
    }
    const storageDirectory = this.getGatewayStorageDirectory(name);
    const configPath = await this.createNamedGatewayConfig(name, binaryPath, storageDirectory, driver, signal);
    const gateway = this.getOrCreateGatewayBookkeeping(name);
    gateway.port = port;
    gateway.bindAddress = bindAddress;
    // The new gateway's config pins the credential store key.
    const { gatewayProcess, processState } = await this.spawnCreatedGateway(
      name,
      binaryPath,
      configPath,
      storageDirectory,
      this.getPinnedKeyStateHome(name),
      gateway,
      'w',
      signal,
    );

    let registered = false;
    try {
      signal.throwIfAborted();
      await this.gatewayManager.addGateway(name, {
        name,
        gateway_endpoint: `http://${bindAddress}:${port}`,
        is_remote: false,
        gateway_port: port,
      });
      registered = true;
      await this.waitForIndependentGateway(gatewayProcess, name, processState, signal);
      signal.throwIfAborted();
    } catch (err: unknown) {
      await this.stopGatewayAfterStartupError(name);
      if (registered) {
        try {
          await this.gatewayManager.removeGateway(name);
        } catch (removeErr: unknown) {
          console.warn(`[openshell-gateway] failed to remove gateway "${name}" after startup error:`, removeErr);
        }
      }
      throw err;
    }
    this._onDidGatewayStart.fire();
  }

  // With failOnProbeError, a check that fails for any reason other than a missing gateway.toml throws
  // instead of reporting the gateway as not created.
  private async isCreatedGateway(name: string, failOnProbeError = false): Promise<boolean> {
    if (name === DEFAULT_GATEWAY_NAME || !GATEWAY_NAME_PATTERN.test(name)) {
      return false;
    }
    try {
      await access(join(this.getGatewayStorageDirectory(name), GATEWAY_CONFIG_FILENAME));
      return true;
    } catch (err: unknown) {
      if (!this.isFileNotFoundError(err)) {
        if (failOnProbeError) {
          throw new Error(`Failed to check gateway.toml for "${name}"`, { cause: err });
        }
        console.warn(`[openshell-gateway] failed to check gateway.toml for "${name}":`, err);
      }
      return false;
    }
  }

  private isFileNotFoundError(err: unknown): boolean {
    return err instanceof Error && 'code' in err && err.code === 'ENOENT';
  }

  private isFileExistsError(err: unknown): boolean {
    return err instanceof Error && 'code' in err && err.code === 'EEXIST';
  }

  async supportsMounts(gateway: GatewayInfo): Promise<boolean> {
    if (gateway.type !== 'local' || gateway.is_remote || !this.isLocalEndpoint(gateway.endpoint)) {
      return false;
    }

    // A gateway Kaiden started can outlive the session that started it (crash, force quit) and be
    // reused by the next one, so its saved config is checked even when this session has no process.
    // Without a saved config the gateway's bind mount settings can't be known (its driver name says
    // nothing about them), so workspaces fall back to uploads.
    return (await this.#supportsMountsFromConfig(gateway)) ?? false;
  }

  /** Returns undefined when Kaiden has no saved config for the gateway. */
  async #supportsMountsFromConfig(gateway: GatewayInfo): Promise<boolean | undefined> {
    // Registered names come from OpenShell's registry, so only names Kaiden could have created
    // are resolved to a storage path.
    if (!GATEWAY_NAME_PATTERN.test(gateway.name)) {
      return undefined;
    }
    const configPath = join(this.getGatewayStorageDirectory(gateway.name), GATEWAY_CONFIG_FILENAME);
    try {
      const config = GatewayConfigSchema.parse(parseToml(await readFile(configPath, 'utf-8')));
      // A saved config with an unknown driver can't be matched to a driver table.
      if (gateway.driver === undefined) {
        return false;
      }
      const driverConfig = config.openshell.drivers[gateway.driver];
      // Since OpenShell 0.1.0, drivers reject host bind mounts unless caller driver config is
      // allowed and resource admission is disabled. Configs written before that fall back to uploads.
      return (
        driverConfig?.enable_bind_mounts === true &&
        driverConfig.allow_driver_config === true &&
        driverConfig.resource_admission?.enabled === false
      );
    } catch (err: unknown) {
      if (this.isFileNotFoundError(err)) {
        return undefined;
      }
      console.warn(`[openshell-gateway] cannot read bind mount settings of "${gateway.name}" from ${configPath}:`, err);
      return false;
    }
  }

  private async startCreatedGateway(name: string, endpoint: string): Promise<void> {
    await this.startGateway(name, signal => this.startCreatedGatewayAttempt(name, endpoint, signal));
  }

  private async startCreatedGatewayAttempt(name: string, endpoint: string, signal: AbortSignal): Promise<void> {
    const binaryPath = this.getGatewayBinaryPath();
    if (!binaryPath) {
      throw new Error('openshell-gateway binary not registered in CLI tool registry');
    }
    const url = new URL(endpoint);
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Gateway "${name}" has an invalid endpoint port`);
    }
    const gatewayBookkeeping = this.getOrCreateGatewayBookkeeping(name);
    gatewayBookkeeping.port = port;
    gatewayBookkeeping.bindAddress = url.hostname;
    const storageDirectory = this.getGatewayStorageDirectory(name);
    const configPath = join(storageDirectory, GATEWAY_CONFIG_FILENAME);
    const credentialKeyPinned = await this.pinCredentialKeyPath(name, configPath, storageDirectory);
    signal.throwIfAborted();
    const { gatewayProcess, processState } = await this.spawnCreatedGateway(
      name,
      binaryPath,
      configPath,
      storageDirectory,
      credentialKeyPinned ? this.getPinnedKeyStateHome(name) : this.getLegacyStateHome(name),
      gatewayBookkeeping,
      'a',
      signal,
    );
    try {
      await this.waitForIndependentGateway(gatewayProcess, name, processState, signal);
    } catch (err: unknown) {
      await this.stopGatewayAfterStartupError(name);
      let logContent = '';
      try {
        logContent = await readFile(join(storageDirectory, GATEWAY_LOG_FILENAME), 'utf-8');
      } catch {
        // ignore if log can't be read
      }
      signal.throwIfAborted();
      if (this.isMigrationError(logContent)) {
        console.warn(`[openshell-gateway] migration error detected for "${name}", backing up database`);
        const backupPath = await this.backupGatewayDatabase(name);
        signal.throwIfAborted();
        this.notificationRegistry.addNotification({
          title: 'OpenShell Gateway database migration error',
          body: `The gateway "${name}" encountered a database migration error. The database has been backed up to ${backupPath}. Restarting the gateway automatically.`,
          extensionId: 'core',
          type: 'warn',
          highlight: true,
          silent: false,
        });
        if (!gatewayBookkeeping.migrationRetryInProgress) {
          if (gatewayBookkeeping.process) {
            throw err;
          }
          gatewayBookkeeping.migrationRetryInProgress = true;
          try {
            console.log(`[openshell-gateway] retrying start for "${name}" after migration error recovery`);
            await this.startCreatedGatewayAttempt(name, endpoint, signal);
            return;
          } catch (retryErr: unknown) {
            const retryMessage = retryErr instanceof Error ? retryErr.message : String(retryErr);
            console.error(`[openshell-gateway] retry after migration error for "${name}" also failed: ${retryMessage}`);
            throw retryErr;
          } finally {
            gatewayBookkeeping.migrationRetryInProgress = false;
          }
        }
      }
      throw err;
    }
  }

  private async spawnCreatedGateway(
    name: string,
    binaryPath: string,
    configPath: string,
    storageDirectory: string,
    stateHome: string,
    gateway: GatewayBookkeeping,
    logFlags: 'a' | 'w',
    signal: AbortSignal,
  ): Promise<{ gatewayProcess: ChildProcess; processState: { spawnError?: Error } }> {
    const args = this.buildArgs(true, configPath, storageDirectory, gateway);
    const logFile = await open(join(storageDirectory, GATEWAY_LOG_FILENAME), logFlags);
    const processState: { spawnError?: Error } = {};
    let gatewayProcess: ChildProcess;
    try {
      signal.throwIfAborted();
      gatewayProcess = spawn(binaryPath, args, {
        stdio: ['ignore', logFile.fd, logFile.fd],
        detached: false,
        env: this.getGatewayEnvironment(binaryPath, stateHome),
      });
      gatewayProcess.once('error', err => (processState.spawnError = err));
      this.trackGatewayProcess(name, gatewayProcess);
    } finally {
      await logFile.close();
    }
    return { gatewayProcess, processState };
  }

  /** The VM driver is the default only where it is validated (macOS and Linux); other platforms keep Podman. */
  getDefaultLocalGatewayDriver(): LocalGatewayDriver {
    return isMac() || isLinux() ? 'vm' : 'podman';
  }

  private getGatewayEnvironment(binaryPath: string, stateHome: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
    env['XDG_STATE_HOME'] = stateHome;
    if (isMac() || isLinux()) {
      // The VM driver finds the bundled e2fsprogs wrappers through PATH.
      env['PATH'] = [dirname(binaryPath), env['PATH']].filter(Boolean).join(delimiter);
    }
    return env;
  }

  async start(options?: OpenshellGatewayStartOptions): Promise<void> {
    const gateway = this.#defaultGatewayBookkeeping;
    await this.startGateway(DEFAULT_GATEWAY_NAME, async signal => {
      const previousPort = gateway.port;
      const previousBindAddress = gateway.bindAddress;
      let started = false;
      try {
        await this.startDefaultGateway(options, signal);
        started = true;
      } finally {
        if (!started) {
          gateway.port = previousPort;
          gateway.bindAddress = previousBindAddress;
        }
      }
    });
  }

  private async startGateway(name: string, start: (signal: AbortSignal) => Promise<void>): Promise<void> {
    // An AbortError, so the kaiden-local auto-start in init() is skipped rather than reported as a failure.
    if (this.#deletingGateways.has(name)) {
      throw new DOMException(`Gateway "${name}" is being deleted`, 'AbortError');
    }
    const gateway = this.getOrCreateGatewayBookkeeping(name);
    const startup = gateway.startups.values().next().value;
    if (startup) {
      return startup;
    }
    if (gateway.process) {
      console.log('[openshell-gateway] already running, skipping start');
      return;
    }
    await this.runGatewayStartup(name, gateway, start);
  }

  private async runGatewayStartup(
    name: string,
    gateway: GatewayBookkeeping,
    start: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (this.#disposed) {
      throw new DOMException('Gateway lifecycle has been disposed', 'AbortError');
    }
    const controller = new AbortController();
    // Deferred so the startup is registered before listeners run and a Stop from one of them cancels it.
    const promise = Promise.resolve().then(() =>
      this.startWithLifecycleEvents(name, gateway, controller.signal, start),
    );
    gateway.startups.set(controller, promise);
    try {
      await promise;
    } finally {
      gateway.startups.delete(controller);
    }
  }

  private async startWithLifecycleEvents(
    name: string,
    gateway: GatewayBookkeeping,
    signal: AbortSignal,
    start: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    // A process that exited on its own was never reported as stopped.
    this.fireDidStopGateway(name, gateway);
    signal.throwIfAborted();
    gateway.started = true;
    // The token stays live for the whole start, so it is cancelled when Stop interrupts readiness too.
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await this.waitForStartupCheck(() => this.waitForWillStartGateway(name, source), signal);
      await start(signal);
    } catch (err: unknown) {
      console.error(`Failed to start gateway "${name}"`, err);
      // Listeners still preparing learn the start failed.
      source.cancel();
      // Startup errors stop the process they spawned; one that would not stop is reported by a later Stop.
      if (!gateway.process) {
        this.fireDidStopGateway(name, gateway);
      }
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
      source.dispose();
    }
  }

  // Extensions get a bounded time: a listener that never settles would leave the gateway starting with no way to stop it.
  private async waitForWillStartGateway(name: string, source: CancellationTokenSource): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        source.cancel();
        reject(
          new Error(
            `Extensions did not prepare gateway "${name}" within ${OpenshellGateway.WILL_START_TIMEOUT_MS / 1000}s`,
          ),
        );
      }, OpenshellGateway.WILL_START_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.openShellRegistry.fireWillStartGateway(name, source.token), timedOut]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private fireDidStopGateway(name: string, gateway: GatewayBookkeeping): void {
    if (gateway.started) {
      gateway.started = false;
      this.openShellRegistry.fireDidStopGateway(name);
    }
  }

  private async startDefaultGateway(
    options: OpenshellGatewayStartOptions | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    // Migration retries enter directly and must preserve the running-process guard.
    if (this.#defaultGatewayBookkeeping.process) {
      console.log('[openshell-gateway] already running, skipping start');
      return;
    }
    const binaryPath = this.getGatewayBinaryPath();
    if (!binaryPath) {
      throw new Error('openshell-gateway binary not registered in CLI tool registry');
    }

    if (options?.port !== undefined) {
      this.#defaultGatewayBookkeeping.port = options.port;
    }
    if (options?.bindAddress !== undefined) {
      this.#defaultGatewayBookkeeping.bindAddress = options.bindAddress;
    }

    const configPath = await this.createGatewayConfig(
      binaryPath,
      options?.driver ?? this.getDefaultLocalGatewayDriver(),
      signal,
      options?.supervisorImage,
    );
    const args = this.buildArgs(options?.disableTls ?? true, configPath);
    // The generated config pins the credential store key; without it the key is at its former default location.
    const stateHome = configPath
      ? this.getPinnedKeyStateHome(DEFAULT_GATEWAY_NAME)
      : this.getLegacyStateHome(DEFAULT_GATEWAY_NAME);
    console.log(`[openshell-gateway] starting: ${binaryPath} ${args.join(' ')}`);
    await this.initializeGatewayLog();
    signal.throwIfAborted();

    const gatewayProcess = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: this.getGatewayEnvironment(binaryPath, stateHome),
    });
    this.trackGatewayProcess(DEFAULT_GATEWAY_NAME, gatewayProcess);

    gatewayProcess.stdout?.on('data', (data: Buffer) => {
      this.#defaultGatewayBookkeeping.logStream?.write(data);
    });

    const stderrChunks: string[] = [];
    gatewayProcess.stderr?.on('data', (data: Buffer) => {
      const text = data.toString().trimEnd();
      this.#defaultGatewayBookkeeping.logStream?.write(data);
      stderrChunks.push(text);
    });

    gatewayProcess.on('exit', (code, signal) => {
      console.log(`[openshell-gateway] exited with code=${code ?? 'none'} signal=${signal ?? 'none'}`);
    });

    // Register the gateway before waiting so that health() can resolve it.
    if (!options?.skipRegistration) {
      try {
        await this.registerGateway();
      } catch (err: unknown) {
        await this.stopGatewayAfterStartupError(DEFAULT_GATEWAY_NAME);
        signal.throwIfAborted();
        throw err;
      }
    }

    try {
      await this.waitForReady(signal);
      signal.throwIfAborted();
    } catch (err: unknown) {
      await this.stopGatewayAfterStartupError(DEFAULT_GATEWAY_NAME);
      signal.throwIfAborted();
      const stderrOutput = stderrChunks.join('\n').trim();
      if (this.isMigrationError(stderrOutput)) {
        console.warn('[openshell-gateway] migration error detected, backing up database');
        const backupPath = await this.backupGatewayDatabase(DEFAULT_GATEWAY_NAME);
        signal.throwIfAborted();
        this.notificationRegistry.addNotification({
          title: 'OpenShell Gateway database migration error',
          body: `The gateway "${DEFAULT_GATEWAY_NAME}" encountered a database migration error. The database has been backed up to ${backupPath}. Restarting the gateway automatically.`,
          extensionId: 'core',
          type: 'warn',
          highlight: true,
          silent: false,
        });
        if (!this.#defaultGatewayBookkeeping.migrationRetryInProgress) {
          if (this.#defaultGatewayBookkeeping.process) {
            throw err;
          }
          this.#defaultGatewayBookkeeping.migrationRetryInProgress = true;
          try {
            console.log('[openshell-gateway] retrying start after migration error recovery');
            await this.startDefaultGateway(options, signal);
            return;
          } catch (retryErr: unknown) {
            const retryMessage = retryErr instanceof Error ? retryErr.message : String(retryErr);
            console.error(`[openshell-gateway] retry after migration error also failed: ${retryMessage}`);
            throw retryErr;
          } finally {
            this.#defaultGatewayBookkeeping.migrationRetryInProgress = false;
          }
        }
      }
      const baseMessage = err instanceof Error ? err.message : String(err);
      throw new Error(stderrOutput ? `${baseMessage}: ${stderrOutput}` : baseMessage);
    }
  }

  async stop(): Promise<void> {
    console.log('[openshell-gateway] stopping');
    await this.stopAndDrainGateway(DEFAULT_GATEWAY_NAME);
  }

  canStopGateway(name: string): boolean {
    const proc = this.#gatewayBookkeeping.get(name)?.process;
    return proc !== undefined && typeof proc.exitCode !== 'number' && !proc.signalCode;
  }

  async stopManagedGateway(name: string): Promise<void> {
    if (!this.#gatewayBookkeeping.has(name)) {
      throw new Error(`Gateway "${name}" is not managed by this instance`);
    }
    await this.stopAndDrainGateway(name);
  }

  async canStartGateway(gateway: Pick<GatewayInfo, 'name' | 'endpoint' | 'is_remote'>): Promise<boolean> {
    if (gateway.is_remote || !this.isLocalEndpoint(gateway.endpoint) || !this.getGatewayBinaryPath()) {
      return false;
    }
    const bookkeeping = this.#gatewayBookkeeping.get(gateway.name);
    if (bookkeeping?.process || bookkeeping?.startups.size) {
      return false;
    }
    return this.isKaidenGateway(gateway.name);
  }

  async startManagedGateway(name: string): Promise<void> {
    const deleteCount = this.#gatewayDeleteCounts.get(name);
    const { gateway_endpoint: endpoint, is_remote } = await this.gatewayManager.getGateway(name);
    if (!(await this.canStartGateway({ name, endpoint, is_remote }))) {
      throw new Error(`Gateway "${name}" cannot be started: it is not a stopped gateway managed by this instance`);
    }
    const pid = await this.readAndValidatePid(name);
    if (pid !== undefined) {
      throw new Error(`A process recorded for ${name} is still alive (PID ${pid}). Stop it before restarting.`);
    }
    // Re-check after the awaits above: a concurrent start may have begun meanwhile, and joining it would
    // fire onDidGatewayStart twice. Nothing awaits between this check and start() registering the startup.
    const bookkeeping = this.#gatewayBookkeeping.get(name);
    if (bookkeeping?.process || bookkeeping?.startups.size) {
      throw new Error(`Gateway "${name}" is already running or starting`);
    }
    // A delete that started and finished during the awaits above leaves no deleting mark for startGateway
    // to see, and starting would register the deleted gateway again.
    if (this.#gatewayDeleteCounts.get(name) !== deleteCount) {
      throw new Error(`Gateway "${name}" was deleted while it was being started`);
    }
    if (name === DEFAULT_GATEWAY_NAME) {
      const port = this.getEndpointPort(endpoint);
      const bindAddress = new URL(endpoint).hostname;
      await this.start({ ...(port === undefined ? {} : { port }), ...(bindAddress ? { bindAddress } : {}) });
    } else {
      await this.startCreatedGateway(name, endpoint);
    }
    this._onDidGatewayStart.fire();
  }

  /** True for kaiden-local and gateways created from Kaiden, whose storage Kaiden owns. */
  private async isKaidenGateway(name: string, failOnProbeError = false): Promise<boolean> {
    return name === DEFAULT_GATEWAY_NAME || this.isCreatedGateway(name, failOnProbeError);
  }

  /**
   * Deletes a registered gateway.
   *
   * A gateway Kaiden runs (kaiden-local, or one created in Kaiden that is still registered with a local
   * endpoint) is stopped, then its VM driver state, storage folder and whole registration folder are removed,
   * which also removes the sandboxes of a VM gateway. kaiden-local may be registered again on a later launch.
   * The delete is refused, before anything is changed, when a process recorded by an earlier session is
   * still alive, and it stops when the gateway cannot be stopped, so the process stays tracked.
   *
   * Any other gateway only loses its registration metadata, like `openshell gateway remove`.
   */
  async deleteManagedGateway(name: string): Promise<DeleteGatewayResult> {
    if (this.#deletingGateways.has(name)) {
      throw new Error(`Gateway "${name}" is already being deleted`);
    }
    // Marked before the first await so a start admitted from now on is rejected.
    this.#deletingGateways.add(name);
    this.#gatewayDeleteCounts.set(name, (this.#gatewayDeleteCounts.get(name) ?? 0) + 1);
    try {
      const registration = (await this.gatewayManager.listGateways()).find(gw => gw.metadata.name === name);
      if (!registration) {
        throw new Error(`Gateway "${name}" is not registered`);
      }
      if (registration.source === 'system') {
        throw new Error(`Gateway "${name}" is installed by the system and cannot be deleted`);
      }
      // A name Kaiden once created can be re-registered to another gateway, so ownership also needs a
      // local registration, as for Start. A failed gateway.toml check throws rather than treating Kaiden's
      // gateway as referenced, which would drop its registration and leave its files behind.
      const ownedByKaiden =
        !registration.metadata.is_remote &&
        this.isLocalEndpoint(registration.metadata.gateway_endpoint) &&
        (await this.isKaidenGateway(name, true));
      if (!ownedByKaiden) {
        await this.gatewayManager.removeGateway(name);
        return { ownedByKaiden };
      }

      // The PID of a process this instance runs is stopped below; any other live PID is left alone.
      const pid = await this.readAndValidatePid(name);
      if (pid !== undefined && pid !== this.#gatewayBookkeeping.get(name)?.process?.pid) {
        throw new Error(`A process recorded for ${name} is still alive (PID ${pid}). Stop it before deleting.`);
      }
      // Covers a start admitted before the delete was marked, including one that finished meanwhile.
      await this.stopAndDrainGateway(name);
      if (name === DEFAULT_GATEWAY_NAME) {
        // The log stream would otherwise keep writing into the deleted folder after a restart.
        this.closeGatewayLog();
      }
      // Storage goes before the registration so a failed removal can be retried.
      const vmStateDirectory = this.getVmDriverStateDirectory(name, 'vm');
      if (vmStateDirectory) {
        await rm(vmStateDirectory, { recursive: true, force: true });
      }
      await rm(this.getPinnedKeyStateHome(name), { recursive: true, force: true });
      await this.removeGatewayStorage(name);
      await this.gatewayManager.deleteGateway(name);
      if (name !== DEFAULT_GATEWAY_NAME) {
        this.#gatewayBookkeeping.delete(name);
      }
      return { ownedByKaiden };
    } finally {
      this.#deletingGateways.delete(name);
    }
  }

  // gateway.toml marks the folder as Kaiden's, so it is removed last: if removing another entry fails,
  // a retry still recognises the gateway as Kaiden's and finishes the cleanup.
  private async removeGatewayStorage(name: string): Promise<void> {
    const storageDirectory = this.getGatewayStorageDirectory(name);
    let entries: string[];
    try {
      entries = await readdir(storageDirectory);
    } catch (err: unknown) {
      if (this.isFileNotFoundError(err)) {
        return;
      }
      throw err;
    }
    for (const entry of entries) {
      if (entry !== GATEWAY_CONFIG_FILENAME) {
        await rm(join(storageDirectory, entry), { recursive: true, force: true });
      }
    }
    await rm(storageDirectory, { recursive: true, force: true });
  }

  // Cancels any in-flight startup, then waits for both the process exit and the startup to settle.
  protected async stopAndDrainGateway(name: string): Promise<void> {
    const startups = [...(this.#gatewayBookkeeping.get(name)?.startups ?? [])];
    for (const [controller] of startups) {
      controller.abort(new DOMException(`Gateway "${name}" startup cancelled by Stop`, 'AbortError'));
    }
    try {
      await this.stopGateway(name);
    } finally {
      await Promise.all(
        startups.map(async ([, promise]) => {
          try {
            await promise;
          } catch (err: unknown) {
            console.debug(`[openshell-gateway] startup of "${name}" ended after Stop:`, err);
          }
        }),
      );
    }
    // Only once the process has exited, so listeners can release what it used.
    const bookkeeping = this.#gatewayBookkeeping.get(name);
    if (bookkeeping) {
      this.fireDidStopGateway(name, bookkeeping);
    }
  }

  isRunning(): boolean {
    return this.canStopGateway(DEFAULT_GATEWAY_NAME);
  }

  @preDestroy()
  async asyncDispose(): Promise<void> {
    this.#disposed = true;
    try {
      await Promise.all(
        [...this.#gatewayBookkeeping.keys()].map(async name => {
          try {
            await this.stopAndDrainGateway(name);
          } catch (err: unknown) {
            console.error(`[openshell-gateway] failed to stop gateway "${name}" during disposal:`, err);
          }
        }),
      );
    } finally {
      this.closeGatewayLog();
      this._onDidGatewayStart.dispose();
      this._onDidGatewayInitFailed.dispose();
      this.#defaultGatewayBookkeeping.process = undefined;
      this.#gatewayBookkeeping.clear();
    }
  }

  private trackGatewayProcess(name: string, gatewayProcess: ChildProcess): void {
    const pidPath = join(this.getGatewayStorageDirectory(name), GATEWAY_PID_FILENAME);

    const pidWritten =
      gatewayProcess.pid !== undefined
        ? writeFile(pidPath, String(gatewayProcess.pid), 'utf-8').catch(() => {})
        : Promise.resolve();

    const cleanup = (): void => {
      const bookkeeping = this.#gatewayBookkeeping.get(name);
      if (bookkeeping?.process === gatewayProcess) {
        bookkeeping.process = undefined;
        pidWritten.then(() => unlink(pidPath).catch(() => {})).catch(() => {});
      }
    };
    gatewayProcess.once('exit', cleanup);
    gatewayProcess.on('error', (err: Error) => {
      console.error(`[openshell-gateway] process error for gateway "${name}":`, err);
      if (gatewayProcess.pid === undefined) cleanup();
    });
    this.getOrCreateGatewayBookkeeping(name).process = gatewayProcess;
  }

  async getGatewayPid(gateway: GatewayInfo): Promise<number | undefined> {
    return this.readAndValidatePid(gateway.name);
  }

  private async readAndValidatePid(name: string): Promise<number | undefined> {
    const pidPath = join(this.getGatewayStorageDirectory(name), GATEWAY_PID_FILENAME);
    try {
      const content = await readFile(pidPath, 'utf-8');
      const pid = Number(content.trim());
      if (!Number.isInteger(pid) || pid <= 0) {
        await unlink(pidPath).catch(() => {});
        return undefined;
      }
      try {
        process.kill(pid, 0);
        return pid;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          await unlink(pidPath).catch(() => {});
          return undefined;
        }
        return pid;
      }
    } catch (err: unknown) {
      if (this.isFileNotFoundError(err)) {
        return undefined;
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read the PID file of gateway "${name}": ${message}`, { cause: err });
    }
  }

  private async stopGatewayAfterStartupError(name: string): Promise<void> {
    try {
      await this.stopGateway(name);
    } catch (err: unknown) {
      console.warn(`[openshell-gateway] failed to stop gateway "${name}" after startup error:`, err);
    }
  }

  private async stopGateway(name: string): Promise<void> {
    const bookkeeping = this.#gatewayBookkeeping.get(name);
    const proc = bookkeeping?.process;
    if (!bookkeeping || !proc) {
      return;
    }
    if (bookkeeping.shutdown) {
      return bookkeeping.shutdown;
    }
    const shutdown = this.stopGatewayProcess(name, proc);
    bookkeeping.shutdown = shutdown;
    try {
      await shutdown;
    } finally {
      bookkeeping.shutdown = undefined;
    }
  }

  private async stopGatewayProcess(name: string, proc: ChildProcess): Promise<void> {
    const stopStartedAt = Date.now();
    await new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        clearTimeout(timeout);
        proc.removeListener('exit', onExit);
        proc.removeListener('error', onError);
      };
      const onExit = (): void => {
        cleanup();
        console.log(`[openshell-gateway] ${name} exited ${Date.now() - stopStartedAt}ms after SIGTERM`);
        resolve();
      };
      const onError = (err: unknown): void => {
        cleanup();
        console.error(`[openshell-gateway] failed to stop gateway "${name}":`, err);
        reject(err);
      };
      proc.once('exit', onExit);
      proc.once('error', onError);
      timeout = setTimeout(() => {
        console.warn(`[openshell-gateway] ${name} did not exit after SIGTERM, sending SIGKILL`);
        timeout = setTimeout(() => {
          cleanup();
          reject(new Error(`Gateway "${name}" did not exit after SIGKILL`));
        }, STOP_TIMEOUT_MS);
        try {
          proc.kill('SIGKILL');
        } catch (err: unknown) {
          onError(err);
        }
      }, GRACEFUL_STOP_TIMEOUT_MS);
      try {
        proc.kill('SIGTERM');
        if (typeof proc.exitCode === 'number' || proc.signalCode) onExit();
      } catch (err: unknown) {
        onError(err);
      }
    });
    const bookkeeping = this.#gatewayBookkeeping.get(name);
    if (bookkeeping?.process === proc) {
      bookkeeping.process = undefined;
    }
  }

  private async runConfigCommand(
    binaryPath: string,
    args: string[],
    signal: AbortSignal,
    env?: Record<string, string>,
  ): Promise<string> {
    signal.throwIfAborted();
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      // Exec requests termination on cancellation but rejects before the config child closes.
      const result = await this.exec.exec(binaryPath, args, {
        env,
        token: source.token,
      });
      return result.stdout;
    } catch (err: unknown) {
      console.debug(`[openshell-gateway] config command "${args[0]}" did not complete:`, err);
      signal.throwIfAborted();
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
      source.dispose();
    }
  }

  private async generateCerts(
    binaryPath: string,
    gatewayDir: string,
    signal: AbortSignal,
    isolate = false,
  ): Promise<void> {
    const args = [
      'generate-certs',
      '--server-san',
      '127.0.0.1',
      '--server-san',
      'localhost',
      '--server-san',
      'host.openshell.internal',
      '--output-dir',
      gatewayDir,
    ];
    if (!isolate) {
      await this.runConfigCommand(binaryPath, args, signal);
      return;
    }
    const isolatedConfigDirectory = join(gatewayDir, 'xdg-config');
    await mkdir(isolatedConfigDirectory, { recursive: true });
    await this.runConfigCommand(binaryPath, args, signal, {
      XDG_CONFIG_HOME: isolatedConfigDirectory,
    });
  }

  private buildArgs(
    disableTls: boolean,
    configPath: string | undefined,
    storageDirectory = this.getGatewayStorageDirectory(DEFAULT_GATEWAY_NAME),
    bookkeeping = this.#defaultGatewayBookkeeping,
  ): string[] {
    const args: string[] = [];
    if (configPath) {
      args.push('--config', configPath);
    }
    args.push('--port', String(bookkeeping.port));
    args.push('--bind-address', bookkeeping.bindAddress);
    if (disableTls) {
      args.push('--disable-tls');
    }
    args.push('--db-url', `sqlite:${join(storageDirectory, 'gateway.db')}?mode=rwc`);
    return args;
  }

  private async getGatewayVersion(binaryPath: string, signal: AbortSignal): Promise<string> {
    const output = await this.runConfigCommand(binaryPath, ['--version'], signal);
    const token = output.split(' ').pop() ?? '';
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(p => p.length === 0 || !Number.isFinite(Number(p)))) {
      throw new Error(`Unable to parse version from: ${output}`);
    }
    return token;
  }

  private async createGatewayConfig(
    binaryPath: string,
    driver: LocalGatewayDriver,
    signal: AbortSignal,
    supervisorImage?: string,
  ): Promise<string | undefined> {
    try {
      let image = supervisorImage;
      if (!image) {
        try {
          const version = await this.getGatewayVersion(binaryPath, signal);
          image = `${SUPERVISOR_IMAGE_BASE}:${version}`;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[openshell-gateway] unable to detect version for supervisor pinning: ${message}`);
        }
      }

      signal.throwIfAborted();
      const storageDirectory = this.getGatewayStorageDirectory(DEFAULT_GATEWAY_NAME);
      const configPath = join(storageDirectory, GATEWAY_CONFIG_FILENAME);
      await mkdir(storageDirectory, { recursive: true });
      await this.generateCerts(binaryPath, storageDirectory, signal);
      const config = Mustache.render(
        gatewayConfigTemplate,
        {
          supervisorImage: image,
          supportsContainerSettings: driver !== 'vm',
          vmStateDir: this.getVmDriverStateDirectory(DEFAULT_GATEWAY_NAME, driver),
          vmSandboxIdentity: this.getVmSandboxIdentity(driver),
          gatewayDir: storageDirectory,
          credentialKeyPath: this.getCredentialKeyPath(storageDirectory),
          q: '"',
          driver,
        },
        { credentialStorage: credentialStorageTemplate },
      );

      signal.throwIfAborted();
      await writeFile(configPath, config, 'utf-8');
      console.log(`[openshell-gateway] generated local gateway config at ${configPath}`);
      return configPath;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[openshell-gateway] failed to generate gateway config: ${message}`);
      signal.throwIfAborted();
      return undefined;
    }
  }

  private async waitForReady(signal: AbortSignal): Promise<void> {
    const endpoint = `http://${this.#defaultGatewayBookkeeping.bindAddress}:${this.#defaultGatewayBookkeeping.port}`;
    console.log(`[openshell-gateway] waiting for server at ${endpoint}`);

    for (let attempt = 0; attempt < MAX_HEALTH_CHECK_ATTEMPTS; attempt++) {
      if (!this.isRunning()) {
        throw new Error('Gateway process exited before becoming ready');
      }

      if (await this.waitForStartupCheck(() => this.isGatewayHealthy(DEFAULT_GATEWAY_NAME), signal)) {
        console.log('[openshell-gateway] server is ready');
        return;
      }

      await delay(HEALTH_CHECK_INTERVAL_MS, undefined, { signal });
    }

    throw new Error(`Gateway did not become ready within ${MAX_HEALTH_CHECK_ATTEMPTS}s`);
  }

  private async waitForStartupCheck<T>(check: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => aborted.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      // Readiness requests are read-only, so a late response cannot resume cancelled startup.
      return await Promise.race([check(), aborted.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async registerGateway(): Promise<void> {
    const endpoint = `http://${this.#defaultGatewayBookkeeping.bindAddress}:${this.#defaultGatewayBookkeeping.port}`;
    try {
      const existing = await this.gatewayManager.getGateway(DEFAULT_GATEWAY_NAME);
      if (existing.gateway_endpoint === endpoint) {
        console.log(`[openshell-gateway] ${DEFAULT_GATEWAY_NAME} already registered at ${endpoint}`);
        return;
      }
      await this.gatewayManager.removeGateway(DEFAULT_GATEWAY_NAME).catch(() => {});
    } catch {
      // Gateway does not exist yet — proceed to register.
    }
    await this.gatewayManager.addGateway(DEFAULT_GATEWAY_NAME, {
      name: DEFAULT_GATEWAY_NAME,
      gateway_endpoint: endpoint,
      is_remote: false,
      gateway_port: this.#defaultGatewayBookkeeping.port,
    });
    console.log(`[openshell-gateway] registered as ${DEFAULT_GATEWAY_NAME} at ${endpoint}`);
  }

  private async initializeGatewayLog(): Promise<void> {
    if (this.#defaultGatewayBookkeeping.logStream) {
      return;
    }

    const logPath = join(this.getGatewayStorageDirectory(DEFAULT_GATEWAY_NAME), GATEWAY_LOG_FILENAME);
    try {
      await mkdir(this.getGatewayStorageDirectory(DEFAULT_GATEWAY_NAME), { recursive: true });
      const stream = createWriteStream(logPath, { flags: 'w' });
      this.#defaultGatewayBookkeeping.logStream = stream;
      stream.on('error', (err: Error) => {
        if (this.#defaultGatewayBookkeeping.logStream === stream) {
          this.#defaultGatewayBookkeeping.logStream = undefined;
        }
        console.error(`[openshell-gateway] unable to write log file ${logPath}: ${err.message}`);
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[openshell-gateway] unable to open log file ${logPath}: ${message}`);
    }
  }

  private closeGatewayLog(): void {
    this.#defaultGatewayBookkeeping.logStream?.end();
    this.#defaultGatewayBookkeeping.logStream = undefined;
  }

  private validateGatewayName(name: string, allowDefault = true): void {
    if (!GATEWAY_NAME_PATTERN.test(name)) {
      throw new Error(
        'Gateway name must start with a lowercase letter or number and contain only lowercase letters, numbers, dots, dashes, or underscores',
      );
    }
    if (!allowDefault && name === DEFAULT_GATEWAY_NAME) {
      throw new Error(`"${DEFAULT_GATEWAY_NAME}" is reserved for the gateway managed by Kaiden`);
    }
  }

  private getGatewayStorageDirectory(name: string): string {
    return join(this.directories.getDataDirectory(), 'openshell-gateways', name);
  }

  /**
   * A short `state_dir` for the VM driver. With OpenShell's default, the driver's socket path
   * is too long for macOS (104 bytes) and the driver fails to start. A name prefix plus a hash
   * keeps the folder short for any gateway name.
   */
  private getVmDriverStateDirectory(name: string, driver: LocalGatewayDriver): string | undefined {
    if (driver !== 'vm') {
      return undefined;
    }
    const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
    return join(this.directories.getDataDirectory(), VM_DRIVER_STATE_FOLDER, `${name.slice(0, 8)}-${hash}`);
  }

  /**
   * XDG_STATE_HOME of a gateway whose credential store key is pinned. OpenShell binds the Podman and
   * Docker driver sockets at `$XDG_STATE_HOME/openshell/run/<driver>/<6 chars>/driver.sock`, and Unix
   * socket paths are limited to about 104 bytes, so on macOS and Linux it is a short folder outside the
   * data folder (which is long under Flatpak). The hash covers the data folder so instances with different
   * data folders don't share it. A socket folder setting for these drivers in OpenShell would make this
   * folder unnecessary.
   *
   * OpenShell doesn't build the driver launcher on Windows, so there is no socket there and the folder
   * stays in the gateway storage folder:
   * https://github.com/ai-openshell/openshell/blob/v0.1.11/crates/openshell-gateway/src/lib.rs#L19-L28
   */
  private getPinnedKeyStateHome(name: string): string {
    if (isWindows()) {
      return this.getLegacyStateHome(name);
    }
    const hash = createHash('sha256').update(`${this.directories.getDataDirectory()}\0${name}`).digest('hex');
    return join(this.directories.getStateDirectory(), hash.slice(0, 8));
  }

  /**
   * XDG_STATE_HOME of a gateway whose credential store key is not pinned. OpenShell keeps that key under
   * XDG_STATE_HOME, so the gateway keeps the folder it always had to keep its saved credentials readable.
   */
  private getLegacyStateHome(name: string): string {
    return join(this.getGatewayStorageDirectory(name), 'state');
  }

  /**
   * The credential store key's former default location, kept so existing gateways keep their key. It is
   * absolute because OpenShell rejects a relative `key_encryption_key_path`, and the data folder can be
   * relative (`KAIDEN_HOME_DIR=./kaiden`).
   */
  private getCredentialKeyPath(storageDirectory: string): string {
    return resolve(storageDirectory, ...OpenshellGateway.CREDENTIAL_KEY_PATH_SEGMENTS);
  }

  /**
   * A created gateway's gateway.toml is only written when the gateway is created, so one created
   * before the credential store key was pinned has no `credential_storage` table. Add it before
   * starting, so the key no longer depends on XDG_STATE_HOME. A gateway whose config can't be
   * updated keeps its previous XDG_STATE_HOME, with the key at the same default location.
   *
   * Returns whether the config sets where the key comes from. A credential storage table without a key
   * path or key variable still uses the default key under XDG_STATE_HOME.
   */
  private async pinCredentialKeyPath(name: string, configPath: string, storageDirectory: string): Promise<boolean> {
    try {
      const content = await readFile(configPath, 'utf-8');
      const config = OpenshellGateway.CREDENTIAL_STORAGE_CONFIG_SCHEMA.parse(parseToml(content));
      const credentialStorage = config.openshell?.gateway?.credential_storage;
      if (credentialStorage !== undefined) {
        return (
          credentialStorage.key_encryption_key_path !== undefined ||
          credentialStorage.key_encryption_key_env !== undefined
        );
      }
      const section = Mustache.render(credentialStorageTemplate, {
        credentialKeyPath: this.getCredentialKeyPath(storageDirectory),
      });
      const separator = content.endsWith('\n') ? '\n' : '\n\n';
      const pinnedContent = `${content}${separator}${section}`;
      // Appending can't extend a table the config defines inline, so make sure the result still parses.
      parseToml(pinnedContent);
      // Write a copy and rename it over the config, so a failed write leaves the config intact. The copy has
      // a unique name and is created exclusively, so Kaiden instances sharing the data folder, or a file the
      // user saved next to the config, can't overwrite each other.
      const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, pinnedContent, { encoding: 'utf-8', flag: 'wx' });
        await rename(temporaryPath, configPath);
      } catch (err: unknown) {
        // A name that already exists isn't this attempt's file to remove.
        if (!this.isFileExistsError(err)) {
          await rm(temporaryPath, { force: true });
        }
        throw err;
      }
      console.log(`[openshell-gateway] pinned the credential store key path of "${name}" in ${configPath}`);
      return true;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[openshell-gateway] unable to pin the credential store key path of "${name}" in ${configPath}, keeping its previous state folder: ${message}`,
      );
      return false;
    }
  }

  /**
   * On Linux with a non-root gateway, a VM sandbox can only create files in a read-write bind
   * mount when its UID/GID match the gateway user's, so new VM sandboxes run as that user.
   */
  private getVmSandboxIdentity(driver: LocalGatewayDriver): { uid: number; gid: number } | undefined {
    if (driver !== 'vm' || !isLinux()) {
      return undefined;
    }
    // Numeric IDs need no passwd lookup, unlike os.userInfo(), so users without a passwd entry work too.
    const uid = process.geteuid?.();
    const gid = process.getegid?.();
    if (uid === undefined || gid === undefined || uid === 0) {
      return undefined;
    }
    return { uid, gid };
  }

  private isMigrationError(output: string): boolean {
    return output.includes('migration error');
  }

  private async backupGatewayDatabase(name: string): Promise<string> {
    const storageDirectory = this.getGatewayStorageDirectory(name);
    for (const file of ['gateway.db', 'gateway.db-wal', 'gateway.db-shm']) {
      await rename(join(storageDirectory, file), join(storageDirectory, `${file}.backup`)).catch(() => {});
    }
    return join(storageDirectory, 'gateway.db.backup');
  }

  private async createNamedGatewayConfig(
    name: string,
    binaryPath: string,
    storageDirectory: string,
    driver: LocalGatewayDriver,
    signal: AbortSignal,
  ): Promise<string> {
    const configPath = join(storageDirectory, GATEWAY_CONFIG_FILENAME);
    await mkdir(storageDirectory, { recursive: true });
    signal.throwIfAborted();
    await this.generateCerts(binaryPath, storageDirectory, signal, true);
    let supervisorImage: string | undefined;
    try {
      supervisorImage = `${SUPERVISOR_IMAGE_BASE}:${await this.getGatewayVersion(binaryPath, signal)}`;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[openshell-gateway] unable to detect version for supervisor pinning: ${message}`);
    }
    signal.throwIfAborted();
    await writeFile(
      configPath,
      Mustache.render(
        gatewayConfigTemplate,
        {
          supervisorImage,
          supportsContainerSettings: driver !== 'vm',
          vmStateDir: this.getVmDriverStateDirectory(name, driver),
          vmSandboxIdentity: this.getVmSandboxIdentity(driver),
          gatewayDir: storageDirectory,
          credentialKeyPath: this.getCredentialKeyPath(storageDirectory),
          q: '"',
          driver,
        },
        { credentialStorage: credentialStorageTemplate },
      ),
      'utf-8',
    );
    return configPath;
  }

  private async waitForIndependentGateway(
    gatewayProcess: ChildProcess,
    name: string,
    processState: { spawnError?: Error },
    signal: AbortSignal,
  ): Promise<void> {
    for (let attempt = 0; attempt < MAX_HEALTH_CHECK_ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      if (processState.spawnError) {
        throw processState.spawnError;
      }
      if (typeof gatewayProcess.exitCode === 'number' || gatewayProcess.signalCode) {
        throw new Error('Gateway process exited before becoming ready');
      }
      try {
        await this.waitForStartupCheck(() => this.gatewayManager.getGatewayInfo(name), signal);
        return;
      } catch {
        signal.throwIfAborted();
        // The gateway may accept connections shortly after its process starts; retry until the timeout.
      }
      await delay(HEALTH_CHECK_INTERVAL_MS, undefined, { signal });
    }
    throw new Error(`Gateway did not become ready within ${MAX_HEALTH_CHECK_ATTEMPTS}s`);
  }
}
