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

import { randomInt } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Disposable, ExtensionContext } from '@openkaiden/api';
import * as extensionApi from '@openkaiden/api';
import type { ContainerExtensionAPI, EndpointConnection } from '@openkaiden/container-extension-api';
import type Dockerode from 'dockerode';
import { inject, injectable } from 'inversify';

import { AdmissionHookHelper } from '/@/helper/admission-hook-helper';
import { MachineHelper } from '/@/helper/machine-helper';
import { ContainerExtensionAPISymbol, ExtensionContextSymbol } from '/@/inject/symbol';

export const GATEWAY_IMAGE =
  'quay.io/ai-openshell/gateway:0.1.12@sha256:c171c95261db6e0d9e245057f21b70896ac9c435d2bc383415914ee72fab3a8c';
const GATEWAY_LABEL = 'ai.openkaiden.openshell-podman-gateway';
const GATEWAY_PORT_LABEL = 'ai.openkaiden.openshell-podman-gateway.port';
const GATEWAY_NAME = 'kaiden';
const LOG_PREFIX = '[openshell-podman-gateway]';

@injectable()
export class GatewayContainerManager implements Disposable {
  private static readonly GATEWAY_HOOK_LABEL = 'ai.openkaiden.openshell-podman-gateway.hook';
  private static readonly GATEWAY_BINARY = '/usr/local/bin/openshell-gateway';
  // The admission hook is copied to this folder of the container filesystem rather than bind mounted: host folders
  // shared into Hyper-V machines (Plan 9) have no executable bit, so the runtime refuses to run the hook from there
  private static readonly HOOK_DIR = '/kaiden-hook';
  // Certificates are generated in, and copied to, this folder of the container filesystem rather than a host bind
  // mount: generate-certs sets permissions on its output folder, which host folders shared into Hyper-V machines
  // (Plan 9) do not support
  private static readonly CERTS_DIR = '/kaiden-certs';
  private static readonly GATEWAY_CONFIG = `[openshell]
version = 2

[openshell.gateway]
compute_driver = "podman"

[openshell.drivers.podman]
enable_bind_mounts = true
# Since OpenShell 0.1.0: accepts driver config (such as mounts) from the caller's sandbox spec.
allow_driver_config = true
# Since OpenShell 0.1.0: admission rejects resources it cannot label, including host bind mounts.
# Disabling it turns off label-based protection for external resources on this gateway.
resource_admission = { enabled = false }

[openshell.gateway.auth]
allow_unauthenticated_users = true

[openshell.gateway.gateway_jwt]
signing_key_path = "${GatewayContainerManager.CERTS_DIR}/jwt/signing.pem"
public_key_path = "${GatewayContainerManager.CERTS_DIR}/jwt/public.pem"
kid_path = "${GatewayContainerManager.CERTS_DIR}/jwt/kid"
`;
  // Readiness: the gateway is polled every second, for about a minute
  private static readonly READY_POLL_INTERVAL_MS = 1_000;
  private static readonly READY_MAX_ATTEMPTS = 60;
  private static readonly READY_REQUEST_TIMEOUT_MS = 2_000;
  // An engine that accepts a request and stops responding must not block the setup queue
  private static readonly INSPECT_TIMEOUT_MS = 5_000;
  // Consecutive attempts to bring back a gateway that stopped after it was registered
  private static readonly MAX_RECOVERY_ATTEMPTS = 3;
  // A failed recovery attempt is retried after this delay times the number of attempts made (5s, then 10s)
  private static readonly RECOVERY_RETRY_DELAY_MS = 5_000;

  @inject(ContainerExtensionAPISymbol)
  private containerExtensionAPI!: ContainerExtensionAPI;

  @inject(ExtensionContextSymbol)
  private extensionContext!: ExtensionContext;

  @inject(MachineHelper)
  private machineHelper!: MachineHelper;

  @inject(AdmissionHookHelper)
  private admissionHookHelper!: AdmissionHookHelper;

  #port: number | undefined;
  // The registered gateway container, watched so that the gateway is set up again when it stops
  #container: Dockerode.Container | undefined;
  #recovering = false;
  #recoveryAttempts = 0;
  #recoveryTimer: NodeJS.Timeout | undefined;
  #disposed = false;
  #subscriptions: Disposable[] = [];
  // Tail of the queued setup attempts, so that overlapping endpoint events never set up two gateways
  #setup: Promise<void> = Promise.resolve();

  async init(): Promise<void> {
    if (!extensionApi.env.isWindows) {
      console.log(`${LOG_PREFIX} not on Windows, skipping`);
      return;
    }

    this.#subscriptions.push(
      this.containerExtensionAPI.onEndpointsChanged(() => {
        this.trySetupGateway().catch((err: unknown) => {
          console.error(`${LOG_PREFIX} failed to setup gateway on endpoint change:`, err);
        });
      }),
      this.containerExtensionAPI.onContainersChanged(() => {
        this.checkGateway().catch((err: unknown) => {
          console.error(`${LOG_PREFIX} failed to check gateway on container change:`, err);
        });
      }),
    );

    await this.trySetupGateway();
  }

  async checkGateway(): Promise<void> {
    // Queued with the setup attempts so that a check never overlaps a setup
    this.#setup = this.#setup.then(() => this.doCheckGateway());
    return this.#setup;
  }

  private async doCheckGateway(): Promise<void> {
    if (this.#disposed) {
      return;
    }

    if (this.#container) {
      if (await this.isRunning(this.#container)) {
        return;
      }
      console.log(`${LOG_PREFIX} gateway container ${this.#container.id} stopped, setting it up again`);
      this.#port = undefined;
      this.#container = undefined;
      this.#recovering = true;
      this.#recoveryAttempts = 0;
    }

    // Only bring back a gateway that stopped after it was registered: the initial setup is driven by endpoint changes
    if (!this.#recovering || this.#recoveryAttempts >= GatewayContainerManager.MAX_RECOVERY_ATTEMPTS) {
      return;
    }

    // This attempt replaces a scheduled one, if any
    this.cancelRecoveryRetry();
    this.#recoveryAttempts++;
    await this.doSetupGateway();
    if (this.#port !== undefined) {
      this.#recovering = false;
    } else if (this.#recoveryAttempts >= GatewayContainerManager.MAX_RECOVERY_ATTEMPTS) {
      console.error(
        `${LOG_PREFIX} gateway could not be set up again after ${this.#recoveryAttempts} attempts, waiting for the next endpoint change`,
      );
    } else {
      this.scheduleRecoveryRetry();
    }
  }

  /**
   * Schedules the next recovery attempt, so that it does not depend on another container or endpoint event.
   */
  private scheduleRecoveryRetry(): void {
    if (this.#disposed) {
      return;
    }
    const delay = GatewayContainerManager.RECOVERY_RETRY_DELAY_MS * this.#recoveryAttempts;
    console.log(`${LOG_PREFIX} retrying to set the gateway up in ${delay / 1000}s`);
    this.#recoveryTimer = setTimeout(() => {
      this.#recoveryTimer = undefined;
      this.checkGateway().catch((err: unknown) => {
        console.error(`${LOG_PREFIX} failed to check gateway on recovery retry:`, err);
      });
    }, delay);
    // A pending retry must not keep the process alive
    this.#recoveryTimer.unref();
  }

  private cancelRecoveryRetry(): void {
    if (this.#recoveryTimer) {
      clearTimeout(this.#recoveryTimer);
      this.#recoveryTimer = undefined;
    }
  }

  private async isRunning(container: Dockerode.Container): Promise<boolean> {
    const abortSignal = AbortSignal.timeout(GatewayContainerManager.INSPECT_TIMEOUT_MS);
    try {
      const { State } = await container.inspect({ abortSignal });
      return State.Running;
    } catch {
      if (abortSignal.aborted) {
        console.log(
          `${LOG_PREFIX} could not inspect gateway container ${container.id} within ${GatewayContainerManager.INSPECT_TIMEOUT_MS / 1000}s, assuming it is stopped`,
        );
      }
      return false;
    }
  }

  async trySetupGateway(): Promise<void> {
    // Each attempt waits for the previous one, then checks again whether the gateway is already set up.
    // doSetupGateway() handles its own errors, so a failed attempt does not stop the following ones.
    this.#setup = this.#setup.then(() => this.doSetupGateway());
    return this.#setup;
  }

  private async doSetupGateway(): Promise<void> {
    if (this.#disposed || this.#port !== undefined) {
      return;
    }

    const endpoints = this.containerExtensionAPI.getEndpoints();
    if (endpoints.length === 0) {
      console.log(`${LOG_PREFIX} no container endpoints available yet`);
      return;
    }

    try {
      const existing = await this.findExistingGatewayContainer(endpoints);
      if (existing?.hasHook) {
        const container = existing.dockerode.getContainer(existing.containerId);
        let started = false;
        try {
          if (existing.state !== 'running') {
            console.log(`${LOG_PREFIX} starting existing gateway container ${existing.containerId}`);
            await container.start();
          } else {
            console.log(
              `${LOG_PREFIX} gateway container ${existing.containerId} is already running on port ${existing.port}`,
            );
          }
          await this.waitForGateway(container, existing.port);
          started = true;
        } catch (err: unknown) {
          // A container that cannot serve would be picked again by every attempt: replace it with one created from
          // the current configuration
          console.error(`${LOG_PREFIX} gateway container ${existing.containerId} failed to start, replacing it:`, err);
          await this.removeGatewayContainer(container);
        }
        if (started) {
          // On failure the healthy container is kept: the next attempt registers it again
          await this.doRegisterGateway(existing.port);
          this.#port = existing.port;
          this.#container = container;
          return;
        }
      }

      const hookDir = this.admissionHookHelper.getHookDirectory();
      if (!hookDir) {
        throw new Error(
          `${this.admissionHookHelper.getAdmissionHookBinary()} binary not found, cannot create the gateway container`,
        );
      }

      if (existing && !existing.hasHook) {
        // Containers created before the admission hook was introduced run the gateway directly
        console.log(
          `${LOG_PREFIX} replacing gateway container ${existing.containerId} that does not run the admission hook`,
        );
        await this.removeGatewayContainer(existing.dockerode.getContainer(existing.containerId));
      } else if (!existing) {
        console.log(`${LOG_PREFIX} no existing gateway container found, creating one`);
      }
      const { container, port } = await this.createGatewayContainer(
        existing?.dockerode ?? endpoints[0].dockerode,
        hookDir,
      );
      try {
        await this.waitForGateway(container, port);
        await this.doRegisterGateway(port);
      } catch (err: unknown) {
        // A gateway that is not serving or not registered can't be used: remove it so that the next attempt
        // starts from scratch
        await this.removeGatewayContainer(container);
        throw err;
      }
      this.#port = port;
      this.#container = container;
    } catch (err: unknown) {
      console.error(`${LOG_PREFIX} failed to ensure gateway container:`, err);
    }
  }

  private async findExistingGatewayContainer(
    endpoints: readonly EndpointConnection[],
  ): Promise<{ dockerode: Dockerode; containerId: string; state: string; port: number; hasHook: boolean } | undefined> {
    for (const endpoint of endpoints) {
      const containers = await endpoint.dockerode.listContainers({ all: true });
      const existing = containers.find(c => c.Labels?.[GATEWAY_LABEL]);

      if (existing) {
        const portStr = existing.Labels?.[GATEWAY_PORT_LABEL];
        const port = portStr ? parseInt(portStr, 10) : undefined;

        if (!port || isNaN(port)) {
          console.error(`${LOG_PREFIX} found gateway container but port label is missing or invalid`);
          return undefined;
        }

        return {
          dockerode: endpoint.dockerode,
          containerId: existing.Id,
          state: existing.State,
          port,
          hasHook: existing.Labels?.[GatewayContainerManager.GATEWAY_HOOK_LABEL] === 'true',
        };
      }
    }
    return undefined;
  }

  private async createGatewayContainer(
    dockerode: Dockerode,
    hookDir: string,
  ): Promise<{ container: Dockerode.Container; port: number }> {
    await this.pullImage(dockerode);

    const gatewayDir = join(this.extensionContext.storagePath, 'gateway');

    const hookArchive = await this.admissionHookHelper.createHookArchive(hookDir, GatewayContainerManager.HOOK_DIR);
    const certsArchive = await this.generateCerts(dockerode);

    // The bind-mount source must exist before the container is created
    await rm(gatewayDir, { recursive: true, force: true });
    await mkdir(gatewayDir, { recursive: true });
    await this.writeGatewayConfig(gatewayDir);

    const port = randomInt(1024, 65536);

    const info = await this.machineHelper.getInfo(dockerode);
    const localDataDir = this.machineHelper.getLocalDataDir(info);
    const systemDriveMountPath = this.getSystemDriveMountPath();

    const container = await dockerode.createContainer({
      Image: GATEWAY_IMAGE,
      // The admission hook is the entrypoint: it serves the hook, registers it in a copy of the gateway config,
      // then launches the gateway command given after '--'
      Entrypoint: [`${GatewayContainerManager.HOOK_DIR}/${this.admissionHookHelper.getAdmissionHookBinary()}`],
      Cmd: [
        'launch',
        '--',
        GatewayContainerManager.GATEWAY_BINARY,
        '--port',
        String(port),
        '--disable-tls',
        '--bind-address',
        '0.0.0.0',
        '--config',
        '/kaiden/gateway.toml',
      ],
      Labels: {
        [GATEWAY_LABEL]: 'true',
        [GATEWAY_PORT_LABEL]: String(port),
        [GatewayContainerManager.GATEWAY_HOOK_LABEL]: 'true',
      },
      ExposedPorts: { [`${port}`]: {} },
      HostConfig: {
        SecurityOpt: ['label=disable'],
        PortBindings: {
          [`${port}/tcp`]: [{ HostPort: String(port) }],
        },
        Mounts: [
          {
            Source: this.machineHelper.getSocketPathFromInfo(info),
            Type: 'bind',
            Target: '/run/user/0/podman/podman.sock',
          },
          {
            Source: gatewayDir,
            Type: 'bind',
            Target: '/kaiden',
          },
          {
            // Same path on both sides: the podman driver bind-mounts files from these folders (sandbox binary,
            // sandbox JWT) into sandbox containers, and the engine resolves those paths on the Podman machine
            Source: `${localDataDir}/state/openshell`,
            Type: 'bind',
            Target: `${localDataDir}/state/openshell`,
          },
          {
            Source: `${localDataDir}/share/openshell`,
            Type: 'bind',
            Target: `${localDataDir}/share/openshell`,
          },
          //system drive should be mounted write as admission hook will
          // translate bind mounts Windows path to that
          {
            Source: systemDriveMountPath,
            Type: 'bind',
            Target: systemDriveMountPath,
          },
        ],
      },
      User: '0',
      Env: [
        'LOGDIR=/kaiden',
        'NO_COLOR=1',
        `XDG_STATE_HOME=${localDataDir}/state`,
        `XDG_DATA_HOME=${localDataDir}/share`,
      ],
    });

    try {
      await this.copyCerts(container, certsArchive);
      await this.copyHook(container, hookArchive);
      await container.start();
    } catch (err: unknown) {
      await this.removeGatewayContainer(container);
      throw err;
    }
    console.log(`${LOG_PREFIX} gateway container created and started on port ${port}`);

    return { container, port };
  }

  /**
   * Waits until the gateway answers on its published port. The gateway serves HTTP on that port, so any response
   * (even a 404) means it is listening, while a refused connection means it is not up yet.
   */
  private async waitForGateway(container: Dockerode.Container, port: number): Promise<void> {
    for (let attempt = 1; attempt <= GatewayContainerManager.READY_MAX_ATTEMPTS; attempt++) {
      let state: Dockerode.ContainerInspectInfo['State'] | undefined;
      try {
        state = (
          await container.inspect({ abortSignal: AbortSignal.timeout(GatewayContainerManager.INSPECT_TIMEOUT_MS) })
        ).State;
      } catch {
        console.error(`${LOG_PREFIX} Failed to inspect gateway container ${container.id}`);
      }

      if (state && !state.Running) {
        throw new Error(`gateway container exited with code ${state.ExitCode}`);
      }

      try {
        const response = await fetch(`http://localhost:${port}/`, {
          signal: AbortSignal.timeout(GatewayContainerManager.READY_REQUEST_TIMEOUT_MS),
        });
        await response.body?.cancel();
        console.log(`${LOG_PREFIX} gateway is ready on port ${port}`);
        return;
      } catch {
        // not listening yet
      }

      if (attempt < GatewayContainerManager.READY_MAX_ATTEMPTS) {
        await sleep(GatewayContainerManager.READY_POLL_INTERVAL_MS);
      }
    }
    throw new Error(
      `gateway did not become ready after ${GatewayContainerManager.READY_MAX_ATTEMPTS} attempts on port ${port}`,
    );
  }

  private async removeGatewayContainer(container: Dockerode.Container): Promise<void> {
    await container
      .remove({ force: true })
      .catch((err: unknown) => console.error(`${LOG_PREFIX} failed to remove gateway container ${container.id}`, err));
  }

  /**
   * Generates the certificates in a container and returns them as a tar archive of
   * {@link GatewayContainerManager.CERTS_DIR}.
   */
  private async generateCerts(dockerode: Dockerode): Promise<Buffer> {
    console.log(`${LOG_PREFIX} generating certificates`);

    const certContainer = await dockerode.createContainer({
      Image: GATEWAY_IMAGE,
      Cmd: [
        'generate-certs',
        '--server-san',
        '127.0.0.1',
        '--server-san',
        'localhost',
        '--server-san',
        'host.openshell.internal',
        '--output-dir',
        GatewayContainerManager.CERTS_DIR,
      ],
      User: '0',
      HostConfig: {
        SecurityOpt: ['label=disable'],
      },
    });

    // No AutoRemove: an auto-removed container can disappear before wait() is registered and its exit code is lost.
    // An exited container that still exists returns its exit code right away, so waiting after start is always safe.
    // The exited container is also needed to read the generated certificates.
    let certsArchive: Buffer;
    try {
      await certContainer.start();
      const { StatusCode } = await certContainer.wait();
      if (StatusCode !== 0) {
        throw new Error(`certificate generation failed with exit code ${StatusCode}`);
      }
      try {
        certsArchive = await buffer(await certContainer.getArchive({ path: GatewayContainerManager.CERTS_DIR }));
      } catch (err: unknown) {
        throw new Error(`failed to read the generated certificates from ${GatewayContainerManager.CERTS_DIR}`, {
          cause: err,
        });
      }
    } finally {
      await certContainer
        .remove({ force: true })
        .catch((err: unknown) => console.error(`${LOG_PREFIX} failed to remove certificate container`, err));
    }
    console.log(`${LOG_PREFIX} certificates generated`);
    return certsArchive;
  }

  /**
   * Extracts the certificates archive into the gateway container, which recreates
   * {@link GatewayContainerManager.CERTS_DIR} there.
   */
  private async copyCerts(container: Dockerode.Container, certsArchive: Buffer): Promise<void> {
    try {
      await container.putArchive(certsArchive, { path: '/' });
    } catch (err: unknown) {
      throw new Error(
        `failed to copy the certificates to ${GatewayContainerManager.CERTS_DIR} in gateway container ${container.id}`,
        { cause: err },
      );
    }
  }

  /**
   * Extracts the admission hook archive into the gateway container, which creates {@link HOOK_DIR} there.
   */
  private async copyHook(container: Dockerode.Container, hookArchive: Buffer): Promise<void> {
    try {
      await container.putArchive(hookArchive, { path: '/' });
    } catch (err: unknown) {
      throw new Error(
        `failed to copy the admission hook to ${GatewayContainerManager.HOOK_DIR} in gateway container ${container.id}`,
        { cause: err },
      );
    }
  }

  private async writeGatewayConfig(gatewayDir: string): Promise<void> {
    const configPath = join(gatewayDir, 'gateway.toml');
    await writeFile(configPath, GatewayContainerManager.GATEWAY_CONFIG);
    console.log(`${LOG_PREFIX} gateway config written to ${configPath}`);
  }

  private async checkImageExists(dockerode: Dockerode): Promise<boolean> {
    try {
      await dockerode.getImage(GATEWAY_IMAGE).inspect();
      return true;
    } catch {
      return false;
    }
  }

  private async pullImage(dockerode: Dockerode): Promise<void> {
    const imageExists = await this.checkImageExists(dockerode);
    if (imageExists) {
      console.log(`${LOG_PREFIX} image ${GATEWAY_IMAGE} already available locally, skipping pull`);
      return;
    }

    console.log(`${LOG_PREFIX} pulling image ${GATEWAY_IMAGE}`);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    try {
      const stream = await dockerode.pull(GATEWAY_IMAGE);
      dockerode.modem.followProgress(
        stream,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        },
        () => {},
      );
    } catch (err: unknown) {
      reject(err);
    }
    return promise;
  }

  private async doRegisterGateway(port: number): Promise<void> {
    const gatewayDir = join(this.getOpenshellGatewaysDir(), GATEWAY_NAME);
    const metadata = {
      name: GATEWAY_NAME,
      gateway_endpoint: `http://localhost:${port}`,
      is_remote: false,
      gateway_port: 0,
      auth_mode: 'plaintext',
    };

    try {
      await mkdir(gatewayDir, { recursive: true });
      await writeFile(join(gatewayDir, 'metadata.json'), JSON.stringify(metadata, undefined, 2), 'utf-8');
    } catch (err: unknown) {
      throw new Error(`failed to register gateway '${GATEWAY_NAME}'`, { cause: err });
    }
    console.log(`${LOG_PREFIX} registered gateway '${GATEWAY_NAME}' at http://localhost:${port}`);
  }

  /**
   * Path of the Windows system drive inside the Podman machine, derived from %SYSTEMDRIVE% (C: -> /mnt/c).
   */
  getSystemDriveMountPath(): string {
    const match = /^([A-Za-z]):/.exec(process.env['SYSTEMDRIVE'] ?? '');
    const letter = match?.[1].toLowerCase();
    return letter ? `/mnt/${letter}` : '/mnt/c';
  }

  /**
   * Mirrors the openshell CLI user config location: $XDG_CONFIG_HOME, then %APPDATA% (Roaming) on Windows.
   */
  getOpenshellGatewaysDir(): string {
    const configRoot =
      [process.env['XDG_CONFIG_HOME'], process.env['APPDATA']].find(Boolean) ?? join(homedir(), 'AppData', 'Roaming');
    return join(configRoot, 'openshell', 'gateways');
  }

  dispose(): void {
    this.#disposed = true;
    this.cancelRecoveryRetry();
    for (const subscription of this.#subscriptions) {
      subscription.dispose();
    }
    this.#subscriptions = [];
  }
}
