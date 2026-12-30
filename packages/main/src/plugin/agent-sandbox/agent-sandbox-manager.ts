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

import { lstat, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, posix, resolve } from 'node:path';

import type { ExecInteractiveSession } from '@ai-openshell/sdk';
import type { Agent, Disposable } from '@openkaiden/api';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import type { WebContents } from 'electron';
import { inject, injectable, preDestroy } from 'inversify';

import { AgentRegistry } from '/@/plugin/agent-registry.js';
import { SandboxConfigWriter } from '/@/plugin/agent-sandbox/sandbox-config-writer.js';
import { type SandboxImage, SandboxImageBuilder } from '/@/plugin/agent-sandbox/sandbox-image-builder.js';
import { type SandboxMcpCredential, SandboxMcpCredentials } from '/@/plugin/agent-sandbox/sandbox-mcp-credentials.js';
import { WritableConfigurationFile } from '/@/plugin/agent-sandbox/writable-configuration-file.js';
import { IPCHandle, WebContentsType } from '/@/plugin/api.js';
import { Directories } from '/@/plugin/directories.js';
import { OpenshellGateway } from '/@/plugin/openshell-cli/openshell-gateway.js';
import { GRPC_CALL_TIMEOUT_MS } from '/@/plugin/openshell-cli/openshell-gateway-manager.js';
import { OpenshellGatewayPoller } from '/@/plugin/openshell-cli/openshell-gateway-poller.js';
import { OpenshellGatewayStateManager } from '/@/plugin/openshell-cli/openshell-gateway-state-manager.js';
import type { BuildImageRuntime } from '/@/plugin/openshell-cli/openshell-image-builder.js';
import { OpenshellNetworkPolicy } from '/@/plugin/openshell-cli/openshell-network-policy.js';
import { OpenshellPolicyManager } from '/@/plugin/openshell-cli/openshell-policy-manager.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellSdkFileTransfer } from '/@/plugin/openshell-cli/openshell-sdk-file-transfer.js';
import { mapSdkSandboxRef } from '/@/plugin/openshell-cli/openshell-sdk-sandbox-mapper.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import { ProjectManager } from '/@/plugin/project/project-manager.js';
import { ProviderRegistry } from '/@/plugin/provider-registry.js';
import { type SandboxSecretResult, SecretManager } from '/@/plugin/secret-manager/secret-manager.js';
import { TaskManager } from '/@/plugin/tasks/task-manager.js';
import { resolveHomePath } from '/@/plugin/util/resolve-home-path.js';
import { InteractiveShellCommand } from '/@/plugin/util/shell-command.js';
import { AgentSandboxSettings } from '/@api/agent-sandbox/agent-sandbox-settings.js';
import type {
  AgentSandboxConfiguration,
  AgentSandboxCreateOptions,
  AgentSandboxId,
  AgentSandboxSummary,
} from '/@api/agent-sandbox-info.js';
import { AgentSandboxValidator } from '/@api/agent-sandbox-validator.js';
import { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { IConfigurationNode } from '/@api/configuration/models.js';
import { IConfigurationRegistry } from '/@api/configuration/models.js';
import type {
  CreateLocalGatewayOptions,
  GatewayInfo,
  GatewaySandboxes,
  LocalGatewayDriver,
  OpenshellBindMount,
  OpenshellUpload,
  SandboxInfo,
} from '/@api/openshell-gateway-info.js';
import {
  ADDON_IMAGES_LABEL,
  AGENT_LABEL,
  decodeWorkspaceLabels,
  MCP_PROVIDERS_LABEL,
  MIN_GATEWAY_VERSION,
  PROFILE_LABEL,
  PROJECT_LABEL,
  SECRET_LABEL,
  TEMPLATE_LABEL,
  WORKSPACE_LABEL,
} from '/@api/openshell-gateway-info.js';
import { TerminalSettings } from '/@api/terminal/terminal-settings.js';

import containerfile from './Containerfile?raw';
import { dedupeOpenshellMounts, partitionOpenshellUploads, resolveOpenshellMountTarget } from './openshell-mounts.js';

const HOME_VARIABLE = '${HOME}';
const LABEL_MAX_LENGTH = 63;
const SOURCES_VARIABLE = '$SOURCES';
const MOUNT_HOME_PREFIX = '$HOME';
// Timeouts for sandbox startup and deletion cleanup for sdk.
const SANDBOX_READY_TIMEOUT_SECONDS = 300;
const SANDBOX_DELETE_TIMEOUT_SECONDS = 120;
const DEFAULT_TERMINAL_SCROLLBACK = 1000;

export interface AgentTerminalClient {
  onData: (content: string) => void;
  onError?: (error: string) => void;
  onEnd: () => void;
}

export interface AgentTerminalHandle {
  write: (content: string) => void;
  resize: (cols: number, rows: number) => void;
  detach: () => void;
}

// an agent session being started; cancelled when its sandbox is deleted or the manager is disposed meanwhile
interface PendingAgentStart {
  sandboxName: string;
  gateway: string;
  cancelled: boolean;
  promise: Promise<SandboxTerminalSession>;
}

interface SandboxTerminalSession {
  // attached consumers: renderer terminals and others (e.g. the CLI through the API server)
  clients: Set<AgentTerminalClient>;
  execSession: ExecInteractiveSession;
  abortController: AbortController;
  write: (param: string) => void;
  resize: (w: number, h: number) => void;
  sandboxName: string;
  gateway: string;
  // mirror of the terminal screen, replayed when a client attaches
  screen: HeadlessTerminal;
  serializer: SerializeAddon;
  ended: boolean;
}

/**
 * Base64url-encode `value` under `labelKey`, split into `labelKey.N` chunks when it exceeds the 63-character label value limit.
 */
export function encodeWorkspaceLabels(value: string, labelKey = WORKSPACE_LABEL): Record<string, string> {
  const encoded = Buffer.from(value).toString('base64url');
  if (encoded.length <= LABEL_MAX_LENGTH) {
    return { [labelKey]: encoded };
  }
  const labels: Record<string, string> = {};
  for (let i = 0, chunk = 0; i < encoded.length; i += LABEL_MAX_LENGTH, chunk++) {
    labels[`${labelKey}.${chunk}`] = encoded.slice(i, i + LABEL_MAX_LENGTH);
  }
  return labels;
}

/**
 * Manages agent sandboxes by delegating to the `kdn` CLI.
 */
@injectable()
export class AgentSandboxManager implements Disposable {
  private readonly sandboxTerminals = new Map<string, SandboxTerminalSession>();
  private readonly startingAgentSessions = new Map<string, PendingAgentStart>();
  // renderer terminals by callback id; ids restart from zero on a renderer reload, so a stale entry is replaced on attach
  private readonly rendererTerminals = new Map<number, AgentTerminalHandle>();
  // bumped on every renderer reload so that a terminal request from the previous renderer is dropped
  private rendererGeneration = 0;
  private readonly disposables: Disposable[] = [];

  constructor(
    @inject(ApiSenderType)
    private readonly apiSender: ApiSenderType,
    @inject(IPCHandle)
    private readonly ipcHandle: IPCHandle,
    @inject(TaskManager)
    private readonly taskManager: TaskManager,
    @inject(WebContentsType)
    private readonly webContents: WebContents,
    @inject(IConfigurationRegistry)
    private readonly configurationRegistry: IConfigurationRegistry,
    @inject(ProviderRegistry)
    private readonly providerRegistry: ProviderRegistry,
    @inject(SecretManager)
    private readonly secretManager: SecretManager,
    @inject(OpenshellSdkClientManager)
    private readonly openshellSdkClientManager: OpenshellSdkClientManager,
    @inject(OpenshellSdkFileTransfer)
    private readonly openshellSdkFileTransfer: OpenshellSdkFileTransfer,
    @inject(AgentRegistry)
    private readonly agentRegistry: AgentRegistry,
    @inject(OpenshellGateway)
    private readonly openshellGateway: OpenshellGateway,
    @inject(OpenshellGatewayStateManager)
    private readonly openshellGatewayStateManager: OpenshellGatewayStateManager,
    @inject(Directories)
    private readonly directories: Directories,
    @inject(OpenshellPolicyManager)
    private readonly openshellPolicyManager: OpenshellPolicyManager,
    @inject(OpenshellNetworkPolicy)
    private readonly openshellNetworkPolicy: OpenshellNetworkPolicy,
    @inject(InteractiveShellCommand)
    private readonly interactiveShellCommand: readonly string[],
    @inject(OpenshellGatewayPoller)
    private readonly openshellGatewayPoller: OpenshellGatewayPoller,
    @inject(SandboxConfigWriter)
    private readonly sandboxConfigWriter: SandboxConfigWriter,
    @inject(AgentSandboxValidator)
    private readonly agentWorkspaceValidator: AgentSandboxValidator,
    @inject(SandboxMcpCredentials)
    private readonly sandboxMcpCredentials: SandboxMcpCredentials,
    @inject(ProjectManager)
    private readonly projectManager: ProjectManager,
    @inject(SandboxImageBuilder)
    private readonly sandboxImageBuilder: SandboxImageBuilder,
  ) {}

  private getGlobalConfigDir(gateway: string, sandboxName: string): string {
    if (/[\\/]|\.\./.test(gateway) || /[\\/]|\.\./.test(sandboxName)) {
      throw new Error(`Invalid sandbox identifier: "${gateway}/${sandboxName}"`);
    }
    return join(this.directories.getAgentWorkspacesConfigDirectory(), gateway, sandboxName);
  }

  async create(options: AgentSandboxCreateOptions): Promise<AgentSandboxId> {
    const suffix = options.name ? ` "${options.name}"` : '';
    const task = this.taskManager.createTask({ title: `Creating sandbox${suffix}` });
    task.state = 'running';
    task.status = 'in-progress';
    try {
      if (options.project !== undefined) {
        options.sourcePath = await this.getProjectFolder(options.project);
      } else if (options.sourcePath) {
        options.sourcePath = resolveHomePath(options.sourcePath);
      }
      if (!options.model) {
        throw new Error('model is required to create a sandbox');
      }

      await this.openshellGatewayStateManager.whenReady();
      const gateway = this.openshellGatewayStateManager
        .listGateways()
        .find(candidate => candidate.name === options.gateway);
      if (!gateway?.gatewayState?.reachable) {
        throw new Error(`gateway "${options.gateway}" is unreachable`);
      }
      if (!gateway.gatewayState.compatible) {
        const reported = gateway.version ? ` (version ${gateway.version})` : '';
        throw new Error(
          `gateway "${options.gateway}"${reported} does not meet the minimum required version ${MIN_GATEWAY_VERSION}`,
        );
      }

      const sandboxName = options.name ?? (options.sourcePath ? basename(options.sourcePath) : undefined);
      if (!sandboxName) {
        throw new Error('sandbox name is required when no project folder is specified');
      }
      const sandboxNameError = this.agentWorkspaceValidator.getSandboxNameValidationError(sandboxName);
      if (sandboxNameError) {
        throw new Error(sandboxNameError);
      }
      let existingSandboxes: SandboxInfo[];
      try {
        existingSandboxes = await this.listGatewaySandboxes(gateway);
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`unable to check existing sandboxes on gateway "${options.gateway}": ${detail}`, {
          cause: err,
        });
      }
      if (this.agentWorkspaceValidator.isSandboxNameTaken(sandboxName, existingSandboxes)) {
        throw new Error(`a sandbox named "${sandboxName}" already exists on gateway "${options.gateway}"`);
      }

      const agent = this.agentRegistry.getAgentRegistration(options.agent);
      if (!agent) {
        throw new Error(`Unable to create sandbox: agent ${options.agent} not registered`);
      }

      const addonImages = this.getWorkspaceAddonImages(agent, options.addonImages);
      for (const image of addonImages) {
        const addonImageError = this.agentWorkspaceValidator.getAddonImageValidationError(image);
        if (addonImageError) {
          throw new Error(addonImageError);
        }
      }

      const runtime = await this.getBuildRuntime(agent, gateway, addonImages);

      if (options.replaceConfig) {
        if (options.sourcePath) {
          await this.sandboxConfigWriter.removeConfig(join(options.sourcePath, '.kaiden'));
        } else if (options.name) {
          await this.sandboxConfigWriter.removeConfig(this.getGlobalConfigDir(options.gateway, options.name));
        }
      }

      const secretResult = await this.ensureModelSecret(options, sandboxName, agent.command);
      let mcpCredentials: SandboxMcpCredential[] = [];
      try {
        // tokens of remote MCP servers stay on the gateway: the agent configuration gets a placeholder instead.
        // Only for the servers selected by the user: the project sandbox.json must not obtain host tokens
        mcpCredentials = await this.sandboxMcpCredentials.create(
          options.gateway,
          sandboxName,
          options.mcp?.servers ?? [],
        );
        const workspaceId = await this.createOpenshell(
          { ...options, addonImages },
          gateway,
          sandboxName,
          agent,
          runtime,
          mcpCredentials,
          secretResult,
        );
        task.status = 'success';
        return workspaceId;
      } catch (err: unknown) {
        await this.deleteAssociatedSecretAndProfile(
          secretResult?.secretName,
          secretResult?.clonedProfile,
          options.gateway,
        );
        await this.sandboxMcpCredentials.remove(
          options.gateway,
          mcpCredentials.map(credential => credential.provider),
        );
        throw err;
      }
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      task.status = 'failure';
      task.error = `Failed to create sandbox: ${detail}`;
      throw new Error(detail);
    } finally {
      this.apiSender.send('agent-sandbox-update');
      task.state = 'completed';
    }
  }

  /** Checks that the folder still exists, otherwise writing the sandbox configuration would create an empty one. */
  private async getProjectFolder(name: string): Promise<string> {
    const { path } = this.projectManager.get(name);
    let isDirectory = false;
    try {
      isDirectory = (await stat(path)).isDirectory();
    } catch (err: unknown) {
      console.error(`Unable to access the folder of project "${name}": ${path}`, err);
    }
    if (!isDirectory) {
      throw new Error(`The folder of project "${name}" is not available`);
    }
    return path;
  }

  /** Agent addon images first, then the selected ones, without duplicates. */
  protected getWorkspaceAddonImages(agent: Agent, selected: string[] = []): string[] {
    return [...new Set([...(this.agentRegistry.getAddonImages(agent) ?? []), ...selected])];
  }

  /**
   * The backend that builds the image of the sandbox, or `undefined` for an agent that starts from an existing image.
   * Throws when the addons can't be installed, so that creation is refused before anything is written.
   */
  private async getBuildRuntime(
    agent: Agent,
    gateway: GatewayInfo,
    addonImages: string[],
  ): Promise<BuildImageRuntime | undefined> {
    if (!this.agentRegistry.supportsAddons(agent)) {
      if (addonImages.length > 0) {
        throw new Error(`addons cannot be added to agent "${agent.name}": it is not provided as an addon`);
      }
      return undefined;
    }
    const addonIds = [agent.addonIds ?? []].flat();
    if ((this.agentRegistry.getAddonImages(agent) ?? []).length < addonIds.length) {
      throw new Error(
        `agent "${agent.name}" is not available: check that the addons catalog provides ${addonIds.join(', ')}`,
      );
    }
    return this.sandboxImageBuilder.getRuntime(gateway);
  }

  /**
   * Builds the addons on the project image, or on the default base image of the preferences without one.
   * An agent that is not provided as an addon starts from the project image or its own base image, as is.
   *
   * @param runtime the backend given by {@link getBuildRuntime}
   * @param addonImages all the addons to apply in order, the agent's own ones included
   */
  private async getSandboxImage(
    projectImage: string | undefined,
    gateway: GatewayInfo,
    agent: Agent,
    runtime: BuildImageRuntime | undefined,
    addonImages: string[],
  ): Promise<SandboxImage> {
    if (!runtime) {
      return { image: projectImage ?? agent.baseImage };
    }
    const from =
      projectImage ??
      this.configurationRegistry
        .getConfiguration(AgentSandboxSettings.SectionName)
        .get<string>(AgentSandboxSettings.DefaultBaseImage);
    if (!from) {
      throw new Error(
        `no image to build the sandbox from: set a project image or the "${AgentSandboxSettings.SectionName}.${AgentSandboxSettings.DefaultBaseImage}" preference`,
      );
    }
    const t0 = performance.now();
    const built = await this.sandboxImageBuilder.build(gateway, runtime, from, addonImages);
    console.log(`[sandbox-timing] buildSandboxImage: ${(performance.now() - t0).toFixed(0)}ms`);
    return built;
  }

  /** Sets the marker of each credential as bearer token of its MCP server in the sandbox configuration. */
  private applyMcpCredentialMarkers(sandbox: AgentSandboxConfiguration, credentials: SandboxMcpCredential[]): void {
    for (const server of sandbox.mcp?.servers ?? []) {
      const credential = credentials.find(c => c.url === server.url);
      if (!credential) {
        continue;
      }
      if (Object.keys(server.headers ?? {}).some(name => name.toLowerCase() === 'authorization')) {
        console.warn(
          `[AgentSandbox] the Authorization header of MCP server '${server.name}' is replaced by its host credential`,
        );
      }
      server.headers = {
        ...Object.fromEntries(
          Object.entries(server.headers ?? {}).filter(([name]) => name.toLowerCase() !== 'authorization'),
        ),
        Authorization: `Bearer ${credential.marker}`,
      };
    }
  }

  private async createOpenshell(
    options: AgentSandboxCreateOptions,
    gateway: GatewayInfo,
    sandboxName: string,
    agent: Agent,
    runtime: BuildImageRuntime | undefined,
    mcpCredentials: SandboxMcpCredential[],
    secretResult?: SandboxSecretResult,
  ): Promise<AgentSandboxId> {
    const connectionInfo = this.providerRegistry.getInferenceConnectionCredentials(options.model);

    const modelName = options.model.split('::')[1] ?? '';
    const rawEndpoint = connectionInfo?.endpoint ?? options.model.split('::')[2] ?? undefined;
    const endpoint = rawEndpoint ? this.openshellNetworkPolicy.rewriteLocalhostUrl(rawEndpoint) : undefined;

    const configDir = options.sourcePath ? undefined : this.getGlobalConfigDir(options.gateway, sandboxName);
    const workspace = await this.sandboxConfigWriter.writeWorkspaceConfig(options, configDir);
    this.applyMcpCredentialMarkers(workspace, mcpCredentials);
    const configurationUploads: OpenshellUpload[] = [];
    const supportsMounts = await this.openshellGateway.supportsMounts(gateway);

    const writable = await Promise.all(
      agent.configurationFiles.map(
        async (base, i) =>
          new WritableConfigurationFile(base, await base.read(), join(tmpdir(), `kaiden-config-${Date.now()}-${i}`)),
      ),
    );

    await agent.preWorkspaceStart({
      model: {
        llmMetadata: connectionInfo?.llmMetadataName ? { name: connectionInfo.llmMetadataName } : undefined,
        model: { label: modelName ?? '' },
        endpoint,
      },
      configurationFiles: writable,
      workspace,
    });

    for (const file of writable) {
      await writeFile(file.localPath, await file.read(), 'utf-8');
      configurationUploads.push({ local: file.localPath, remote: file.path });
    }

    const skillUploads = await this.buildOpenshellSkillUploads(options.skills, agent.destinationSkillsFolder);

    const workspaceFiles = await this.buildOpenshellFilesystem(options.sourcePath, workspace, supportsMounts);
    // Skills are always uploaded: bind mounting them would make the container runtime create the missing
    // skills folder parents (e.g. ~/.claude) as root, so agent config uploads into them would fail.
    const uploads = this.dedupeOpenshellUploads([...configurationUploads, ...skillUploads, ...workspaceFiles.uploads]);
    const mounts = dedupeOpenshellMounts(workspaceFiles.mounts);

    const env = workspace.environment
      ?.filter(entry => typeof entry.value === 'string' && entry.value !== '')
      .reduce<Record<string, string>>((acc, entry) => {
        acc[entry.name] = entry.value as string;
        return acc;
      }, {});

    // built last, so that an invalid mount or skill fails before a long build
    const sandboxImage = await this.getSandboxImage(
      workspace.image,
      gateway,
      agent,
      runtime,
      options.addonImages ?? [],
    );
    // the variables set in the sandbox configuration win over the ones of the image
    const environment = { ...sandboxImage.environment, ...env };
    const driverConfig = {
      ...(mounts.length > 0 ? { mounts: mounts.map(mount => ({ ...mount })) } : {}),
      ...sandboxImage.driverConfig,
    };
    const t0 = performance.now();

    const sdkClient = await this.openshellSdkClientManager.getClient(options.gateway);
    await sdkClient.sandbox.create({
      name: sandboxName,
      image: sandboxImage.image,
      providers:
        mcpCredentials.length > 0
          ? [...(options.secrets ?? []), ...mcpCredentials.map(credential => credential.provider)]
          : options.secrets,
      environment: Object.keys(environment).length > 0 ? environment : undefined,
      labels: {
        gateway: options.gateway,
        ...(options.sourcePath ? encodeWorkspaceLabels(options.sourcePath) : {}),
        [AGENT_LABEL]: options.agent,
        ...(secretResult?.secretName ? { [SECRET_LABEL]: secretResult.secretName } : {}),
        ...(secretResult?.clonedProfile ? { [PROFILE_LABEL]: secretResult.clonedProfile } : {}),
        ...(mcpCredentials.length > 0
          ? encodeWorkspaceLabels(mcpCredentials.map(credential => credential.provider).join(','), MCP_PROVIDERS_LABEL)
          : {}),
        ...(options.project !== undefined ? encodeWorkspaceLabels(options.project, PROJECT_LABEL) : {}),
        ...(options.template ? encodeWorkspaceLabels(options.template, TEMPLATE_LABEL) : {}),
        ...(options.addonImages?.length
          ? encodeWorkspaceLabels(options.addonImages.join(','), ADDON_IMAGES_LABEL)
          : {}),
      },
      tty: true,
      rawSpec:
        gateway.driver && Object.keys(driverConfig).length > 0
          ? {
              template: {
                image: sandboxImage.image,
                driverConfig: { [gateway.driver]: driverConfig },
              },
            }
          : undefined,
    });
    // Show phase for provisioning now then create will refreshes the ready or error phase later
    this.apiSender.send('agent-sandbox-update');
    const sandboxRef = await sdkClient.sandbox.waitReady(sandboxName, SANDBOX_READY_TIMEOUT_SECONDS);
    const tSandbox = performance.now();
    console.log(`[sandbox-timing] createSandbox: ${(tSandbox - t0).toFixed(0)}ms`);

    try {
      await this.sandboxMcpCredentials.resolve(
        options.gateway,
        sandboxName,
        mcpCredentials,
        configurationUploads.map(upload => upload.local),
      );
      for (const upload of uploads) {
        await this.openshellSdkFileTransfer.uploadToSandbox(sandboxName, upload.local, upload.remote, options.gateway);
      }

      // cloned profile already contains the endpoint
      const networkPolicy = this.openshellNetworkPolicy.buildPolicyObject(
        workspace.network,
        secretResult?.clonedProfile ? undefined : endpoint,
        // only the servers selected by the user: the project sandbox.json must not open the network
        options.mcp?.servers && { servers: options.mcp.servers, agentCommand: agent.command },
      );
      if (networkPolicy) {
        await this.openshellPolicyManager.updatePolicy(sandboxName, networkPolicy, options.gateway);
      }

      const tPolicy = performance.now();
      console.log(`[sandbox-timing] updatePolicy: ${(tPolicy - tSandbox).toFixed(0)}ms`);

      // the agent lifecycle belongs to the sandbox: start it now so the terminal only has to attach
      try {
        await this.ensureAgentSession(sandboxRef.id, sandboxName, options.gateway, async () => agent.command);
      } catch (err: unknown) {
        console.warn(`Unable to start agent in sandbox "${sandboxName}":`, err);
      }
      console.log(`[sandbox-timing] total createOpenshell: ${(tPolicy - t0).toFixed(0)}ms`);
    } catch (err) {
      try {
        await sdkClient.sandbox.delete(sandboxName);
        await sdkClient.sandbox.waitDeleted(sandboxName, SANDBOX_DELETE_TIMEOUT_SECONDS);
      } catch (cleanupError) {
        const detail = err instanceof Error ? err.message : String(err);
        const cleanupDetail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`${detail}; failed to clean up sandbox "${sandboxName}": ${cleanupDetail}`, { cause: err });
      }
      throw err;
    }

    return { id: sandboxName };
  }

  async checkWorkspaceConfigExists(sourcePath: string): Promise<boolean> {
    if (!sourcePath) return false;
    return this.sandboxConfigWriter.configExists(join(resolveHomePath(sourcePath), '.kaiden'));
  }

  async checkGlobalWorkspaceConfigExists(gateway: string, name: string): Promise<boolean> {
    if (!gateway || this.agentWorkspaceValidator.getSandboxNameValidationError(name)) return false;
    let configDir: string;
    try {
      configDir = this.getGlobalConfigDir(gateway, name);
    } catch (err: unknown) {
      console.error(`invalid sandbox identifier "${gateway}/${name}"`, err);
      return false;
    }
    return this.sandboxConfigWriter.configExists(configDir);
  }

  private async buildOpenshellSkillUploads(
    skills: string[] | undefined,
    destinationSkillsFolder: string,
  ): Promise<OpenshellUpload[]> {
    if (!skills?.length) {
      return [];
    }

    const remoteBase = this.resolveOpenshellSkillsDestination(destinationSkillsFolder);
    const resolved = await Promise.all(skills.map(skillPath => realpath(skillPath)));
    return resolved.map(local => ({ local, remote: remoteBase }));
  }

  private async buildOpenshellFilesystem(
    sourcePath: string | undefined,
    workspace: AgentSandboxConfiguration,
    supportsMounts: boolean,
  ): Promise<{ uploads: OpenshellUpload[]; mounts: OpenshellBindMount[] }> {
    const { uploads, mounts } = await partitionOpenshellUploads(
      sourcePath ? [{ local: await realpath(sourcePath), remote: '.' }] : [],
      { supportsMounts },
    );

    for (const mount of workspace.mounts ?? []) {
      const raw = this.resolveHostPath(mount.host, sourcePath);
      const remote = this.resolveOpenshellSandboxPath(mount.target);
      if (!raw || !remote) {
        console.warn(
          `[AgentSandboxManager] skipping mount "${mount.host}" → "${mount.target}": cannot resolve without a project folder`,
        );
        continue;
      }
      let local: string;
      try {
        local = await realpath(raw);
      } catch {
        throw new Error(`Mount host path does not exist: ${raw}`);
      }
      const mountTarget = supportsMounts ? resolveOpenshellMountTarget(remote) : undefined;
      if (mountTarget) {
        mounts.push({ type: 'bind', source: local, target: mountTarget, read_only: mount.ro });
      } else {
        uploads.push({ local, remote: await this.resolveUploadRemotePath(local, remote) });
      }
    }
    return { uploads, mounts };
  }

  private async resolveUploadRemotePath(local: string, remote: string): Promise<string> {
    try {
      const stats = await lstat(local);
      if (stats.isDirectory()) {
        const localBase = basename(local);
        if (localBase !== '' && posix.basename(remote) === localBase) {
          return posix.dirname(remote);
        }
      }
    } catch {
      // Leave remote unchanged when the local path cannot be inspected.
    }
    return remote;
  }

  private resolveHostPath(path: string, sourcePath: string | undefined): string | undefined {
    if (path === SOURCES_VARIABLE) {
      return sourcePath;
    }
    if (path.startsWith(`${SOURCES_VARIABLE}/`)) {
      return sourcePath ? resolve(sourcePath, path.slice(SOURCES_VARIABLE.length + 1)) : undefined;
    }
    if (path === MOUNT_HOME_PREFIX) {
      return homedir();
    }
    if (path.startsWith(`${MOUNT_HOME_PREFIX}/`)) {
      return resolve(homedir(), path.slice(MOUNT_HOME_PREFIX.length + 1));
    }
    if (path === '~' || path.startsWith('~/')) {
      return resolveHomePath(path);
    }
    if (isAbsolute(path)) {
      return path;
    }
    return undefined;
  }

  private resolveOpenshellSandboxPath(path: string): string | undefined {
    if (path === SOURCES_VARIABLE) {
      return '.';
    }
    if (path.startsWith(`${SOURCES_VARIABLE}/`)) {
      return path.slice(SOURCES_VARIABLE.length + 1);
    }
    if (path === MOUNT_HOME_PREFIX) {
      return '~';
    }
    if (path.startsWith(`${MOUNT_HOME_PREFIX}/`)) {
      return posix.join('~', path.slice(MOUNT_HOME_PREFIX.length + 1));
    }
    if (path.length > 0) {
      return path;
    }
    return undefined;
  }

  private dedupeOpenshellUploads(uploads: OpenshellUpload[]): OpenshellUpload[] {
    const deduped: OpenshellUpload[] = [];
    const seen = new Set<string>();
    for (const upload of uploads) {
      const key = `${upload.local}\u0000${upload.remote}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      deduped.push(upload);
    }
    return deduped;
  }

  private resolveOpenshellSkillsDestination(destinationSkillsFolder: string): string {
    if (destinationSkillsFolder === HOME_VARIABLE) {
      return '.';
    }

    for (const str of [`${HOME_VARIABLE}/`, '~/']) {
      if (destinationSkillsFolder.startsWith(str)) {
        return destinationSkillsFolder.slice(str.length);
      }
    }

    if (destinationSkillsFolder.includes('..')) {
      throw new Error(`Invalid destination skills folder: ${destinationSkillsFolder}`);
    }

    return destinationSkillsFolder;
  }

  /**
   * Ensure a secret exists for the sandbox. The secret is named
   * `$sandboxName-$uuid` and linked to the sandbox rather than
   * the inference connection.
   */
  async ensureModelSecret(
    options: AgentSandboxCreateOptions,
    sandboxName: string,
    agentCommand: string,
  ): Promise<SandboxSecretResult | undefined> {
    if (options.sandboxConfiguration?.secrets?.length) {
      return undefined;
    }

    return this.ensureModelSecretFromConfig(options, sandboxName, agentCommand);
  }

  private async ensureModelSecretFromConfig(
    options: AgentSandboxCreateOptions,
    sandboxName: string,
    agentCommand: string,
  ): Promise<SandboxSecretResult | undefined> {
    const result = await this.secretManager.ensureSecretForSandbox(
      sandboxName,
      options.model,
      agentCommand,
      options.gateway,
    );
    if (!result) return undefined;

    options.secrets = [...new Set([...(options.secrets ?? []), result.secretName])];

    return result;
  }

  async remove(id: string, gateway: string): Promise<AgentSandboxId> {
    const workspaces = await this.listOpenshellSandboxes(gateway);
    const workspace = workspaces.flatMap(entry => entry.sandboxes).find(ws => ws.id === id);
    const workspaceName = workspace?.name ?? id;
    await this.deleteWorkspace(workspaceName, gateway, workspace?.labels);
    return { id };
  }

  private async deleteWorkspace(name: string, gateway: string, labels?: Record<string, string>): Promise<void> {
    const task = this.taskManager.createTask({ title: `Deleting sandbox "${name}"` });
    task.state = 'running';
    task.status = 'in-progress';
    let earlyRefresh: ReturnType<typeof setTimeout> | undefined;
    try {
      const sdkClient = await this.openshellSdkClientManager.getClient(gateway);
      // Preserve the cli's early refresh while delete waits for the sandbox to stop.
      earlyRefresh = setTimeout(() => this.apiSender.send('agent-sandbox-update'), 500);
      // delete doesnt log like create does so matched the convention here
      console.log(`[sandbox-timing] deleteSandbox: deleting "${name}" on gateway "${gateway}"`);
      await sdkClient.sandbox.delete(name);
      try {
        await sdkClient.sandbox.waitDeleted(name, SANDBOX_DELETE_TIMEOUT_SECONDS);
      } catch (waitErr: unknown) {
        const detail = waitErr instanceof Error ? waitErr.message : String(waitErr);
        console.warn(`[sandbox-timing] deleteSandbox: waitDeleted failed for "${name}": ${detail}`);
      }
      this.apiSender.send('agent-sandbox-update');
      this.closeWorkspaceTerminals(name, gateway);
      // before the local files: failing to delete them must not leave credentials on the gateway
      await this.sandboxMcpCredentials.remove(
        gateway,
        decodeWorkspaceLabels(labels ?? {}, MCP_PROVIDERS_LABEL)?.split(',') ?? [],
      );
      await rm(this.getGlobalConfigDir(gateway, name), { recursive: true, force: true });
      await this.deleteAssociatedSecretAndProfile(labels?.[SECRET_LABEL], labels?.[PROFILE_LABEL], gateway);
      task.status = 'success';
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      task.status = 'failure';
      task.error = `Failed to delete sandbox: ${detail}`;
      throw new Error(detail);
    } finally {
      clearTimeout(earlyRefresh);
      this.apiSender.send('agent-sandbox-update');
      task.state = 'completed';
    }
  }

  /**
   * Delete the secret and provider profile associated with a sandbox via their labels.
   * Failures are logged but not rethrown so sandbox deletion itself is not blocked.
   */
  private async deleteAssociatedSecretAndProfile(
    secretName: string | undefined,
    profileName: string | undefined,
    gateway: string,
  ): Promise<void> {
    if (secretName) {
      try {
        await this.secretManager.remove(secretName, gateway);
      } catch (err: unknown) {
        console.error(`[AgentSandboxManager] failed to delete secret "${secretName}"`, err);
      }
    }

    if (profileName) {
      try {
        await this.secretManager.removeProfile(profileName, gateway);
      } catch (err: unknown) {
        console.error(`[AgentSandboxManager] failed to delete profile "${profileName}"`, err);
      }
    }
  }

  private findSandboxWithGateway(
    workspaces: GatewaySandboxes[],
    id: string,
  ): { sandbox: GatewaySandboxes['sandboxes'][number]; gatewayName: string } | undefined {
    for (const gw of workspaces) {
      const sandbox = gw.sandboxes.find(ws => ws.id === id);
      if (sandbox) {
        return { sandbox, gatewayName: gw.gateway.name };
      }
    }
    return undefined;
  }

  private resolveConfigDir(sandbox: { sourcePath?: string; name: string }, gatewayName: string): string {
    return sandbox.sourcePath
      ? join(sandbox.sourcePath, '.kaiden')
      : this.getGlobalConfigDir(gatewayName, sandbox.name);
  }

  async getConfiguration(id: string): Promise<AgentSandboxConfiguration> {
    const workspaces = await this.listOpenshellSandboxes();
    const match = this.findSandboxWithGateway(workspaces, id);
    if (!match) {
      throw new Error(`sandbox "${id}" not found. Use "sandbox list" to see available sandboxes.`);
    }
    return this.sandboxConfigWriter.readConfig(this.resolveConfigDir(match.sandbox, match.gatewayName));
  }

  async updateConfiguration(id: string, config: Partial<AgentSandboxConfiguration>): Promise<void> {
    const workspaces = await this.listOpenshellSandboxes();
    const match = this.findSandboxWithGateway(workspaces, id);
    if (!match) {
      throw new Error(`sandbox "${id}" not found. Use "sandbox list" to see available sandboxes.`);
    }
    await this.sandboxConfigWriter.updateWorkspaceConfig(
      this.resolveConfigDir(match.sandbox, match.gatewayName),
      config,
    );
    this.apiSender.send('agent-sandbox-update');
  }

  async updateSummary(id: string, update: Pick<AgentSandboxSummary, 'name'>): Promise<void> {
    const instancesPath = join(homedir(), '.kdn', 'instances.json');
    const raw = await readFile(instancesPath, 'utf-8');
    const instances: unknown[] = JSON.parse(raw) as unknown[];
    const entry = instances.find(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && (item as Record<string, unknown>)['id'] === id,
    );
    if (!entry) {
      throw new Error(`sandbox "${id}" not found in instances.json`);
    }
    if (update.name !== undefined) {
      entry['name'] = update.name;
    }
    await writeFile(instancesPath, JSON.stringify(instances, undefined, 4) + '\n', 'utf-8');
  }

  async listOpenshellSandboxes(gateway?: string): Promise<GatewaySandboxes[]> {
    const gateways = this.openshellGatewayStateManager
      .listGateways()
      .filter(gw => gateway === undefined || gw.name === gateway);
    if (gateways.length === 0) {
      return [];
    }

    const results: GatewaySandboxes[] = [];
    for (const gateway of gateways) {
      try {
        results.push({ gateway, sandboxes: await this.listGatewaySandboxes(gateway) });
      } catch (err: unknown) {
        console.warn(
          `[openshell] failed to list sandboxes for gateway ${gateway.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
        results.push({ gateway, sandboxes: [] });
      }
    }
    return results;
  }

  private async listGatewaySandboxes(gateway: GatewayInfo): Promise<SandboxInfo[]> {
    const client = await this.openshellSdkClientManager.getClient(gateway.name);
    const refs = client.sandbox.list({
      workspace: OpenshellWorkspaceDefaults.WORKSPACE,
    });
    const sandboxes: SandboxInfo[] = (await refs.all()).map(mapSdkSandboxRef);
    for (const sandbox of sandboxes) {
      if (sandbox.labels) {
        sandbox.sourcePath = decodeWorkspaceLabels(sandbox.labels);
        sandbox.project = decodeWorkspaceLabels(sandbox.labels, PROJECT_LABEL);
        sandbox.template = decodeWorkspaceLabels(sandbox.labels, TEMPLATE_LABEL);
        sandbox.addonImages = decodeWorkspaceLabels(sandbox.labels, ADDON_IMAGES_LABEL)?.split(',');
      }
    }
    return sandboxes;
  }

  async listOpenshellGateways(): Promise<GatewayInfo[]> {
    return [...this.openshellGatewayStateManager.listGateways()];
  }

  async getDefaultLocalGatewayDriver(): Promise<LocalGatewayDriver> {
    return this.openshellGateway.getDefaultLocalGatewayDriver();
  }

  async createLocalGateway(options: CreateLocalGatewayOptions): Promise<GatewayInfo[]> {
    const task = this.taskManager.createTask({ title: `Creating local gateway "${options.name.trim()}"` });
    task.state = 'running';
    task.status = 'in-progress';
    try {
      await this.openshellGateway.createLocalGateway(options);
      await this.openshellGatewayStateManager.refresh();
      task.status = 'success';
      return this.listOpenshellGateways();
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      task.status = 'failure';
      task.error = `Failed to create local gateway: ${detail}`;
      throw new Error(detail);
    } finally {
      task.state = 'completed';
    }
  }

  async stopOpenshellGateway(name: string): Promise<void> {
    const task = this.taskManager.createTask({ title: `Stopping gateway "${name}"` });
    task.state = 'running';
    task.status = 'in-progress';
    let stopped = false;
    try {
      await this.openshellGateway.stopManagedGateway(name);
      stopped = true;
      try {
        await this.openshellGatewayStateManager.refresh();
      } finally {
        this.apiSender.send('agent-sandbox-update');
      }
      task.status = 'success';
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      task.status = 'failure';
      task.error = stopped
        ? `Gateway "${name}" stopped, but failed to refresh gateway state: ${detail}`
        : `Failed to stop gateway "${name}": ${detail}`;
      console.error(task.error);
      throw new Error(task.error, { cause: err });
    } finally {
      task.state = 'completed';
    }
  }

  async startOpenshellGateway(name: string): Promise<void> {
    const task = this.taskManager.createTask({ title: `Starting gateway "${name}"` });
    task.state = 'running';
    task.status = 'in-progress';
    let started = false;
    try {
      await this.openshellGateway.startManagedGateway(name);
      started = true;
      try {
        await this.openshellGatewayStateManager.refresh();
      } finally {
        this.apiSender.send('agent-sandbox-update');
      }
      task.status = 'success';
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      task.status = 'failure';
      task.error = started
        ? `Gateway "${name}" started, but failed to refresh gateway state: ${detail}`
        : `Failed to start gateway "${name}": ${detail}`;
      console.error(task.error);
      throw new Error(task.error, { cause: err });
    } finally {
      task.state = 'completed';
    }
  }

  async deleteOpenshellGateway(name: string): Promise<void> {
    const task = this.taskManager.createTask({ title: `Deleting gateway "${name}"` });
    task.state = 'running';
    task.status = 'in-progress';
    try {
      const { ownedByKaiden } = await this.openshellGateway.deleteManagedGateway(name);
      this.openshellSdkClientManager.invalidate(name);
      // A referenced gateway keeps its sandboxes, so their sandbox settings are kept for when it is added again.
      if (ownedByKaiden) {
        try {
          // Only registered names reach this point, and the registry accepts single path components only.
          await rm(join(this.directories.getAgentWorkspacesConfigDirectory(), name), { recursive: true, force: true });
        } catch (err: unknown) {
          // The gateway is already gone, so leftover sandbox settings do not fail the delete.
          console.warn(`Failed to remove the sandbox settings of deleted gateway "${name}":`, err);
        }
      }
      task.status = 'success';
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      task.status = 'failure';
      task.error = `Failed to delete gateway "${name}": ${detail}`;
      console.error(task.error);
      throw new Error(task.error, { cause: err });
    } finally {
      // A failed delete may still have removed part of the gateway, so the state is refreshed either way.
      try {
        await this.openshellGatewayStateManager.refresh();
      } catch (err: unknown) {
        console.error(`Failed to refresh gateway state after deleting gateway "${name}":`, err);
      } finally {
        this.apiSender.send('agent-sandbox-update');
        task.state = 'completed';
      }
    }
  }

  async deleteOpenshellSandbox(name: string, gateway: string): Promise<void> {
    const workspaces = await this.listOpenshellSandboxes(gateway);
    const workspace = workspaces.flatMap(entry => entry.sandboxes).find(ws => ws.name === name);
    await this.deleteWorkspace(name, gateway, workspace?.labels);
  }

  async startOpenshellSandbox(name: string, gateway: string): Promise<void> {
    await this.changeSandboxRunState(name, gateway, 'start', client =>
      client.raw.startSandbox(
        { name, workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE },
        { timeoutMs: GRPC_CALL_TIMEOUT_MS },
      ),
    );
  }

  async stopOpenshellSandbox(name: string, gateway: string): Promise<void> {
    await this.changeSandboxRunState(name, gateway, 'stop', client =>
      client.raw.stopSandbox(
        { name, workspaceScope: OpenshellWorkspaceDefaults.WORKSPACE_SCOPE },
        { timeoutMs: GRPC_CALL_TIMEOUT_MS },
      ),
    );
    this.closeWorkspaceTerminals(name, gateway);
  }

  private async changeSandboxRunState(
    name: string,
    gateway: string,
    action: 'start' | 'stop',
    run: (client: Awaited<ReturnType<OpenshellSdkClientManager['getClient']>>) => Promise<unknown>,
  ): Promise<void> {
    const verb = action === 'start' ? 'Starting' : 'Stopping';
    const task = this.taskManager.createTask({ title: `${verb} sandbox "${name}"` });
    task.state = 'running';
    task.status = 'in-progress';
    try {
      const sdkClient = await this.openshellSdkClientManager.getClient(gateway);
      await run(sdkClient);
      task.status = 'success';
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[AgentSandboxManager] failed to ${action} sandbox "${name}" on gateway "${gateway}"`, err);
      task.status = 'failure';
      task.error = `Failed to ${action} sandbox: ${detail}`;
      throw new Error(task.error, { cause: err });
    } finally {
      this.apiSender.send('agent-sandbox-update');
      task.state = 'completed';
    }
  }

  async shellInAgentWorkspace(
    name: string,
    gateway: string,
    onData: (data: string) => void,
    onError: (error: string) => void,
    onEnd: () => void,
  ): Promise<{
    write: (param: string) => void;
    resize: (w: number, h: number) => void;
    execSession: ExecInteractiveSession;
    abortController: AbortController;
  }> {
    const abortController = new AbortController();
    const sdkClient = await this.openshellSdkClientManager.getClient(gateway);
    const execSession = await sdkClient.sandbox.execInteractive(name, [...this.interactiveShellCommand], {
      tty: true,
      signal: abortController.signal,
    });

    (async (): Promise<void> => {
      for await (const event of execSession.output) {
        if ('type' in event) {
          break;
        }
        const text = event.data.toString();
        if (event.stream === 'stdout') {
          onData(text);
        } else {
          onError(text);
        }
      }
      onEnd();
    })().catch((err: unknown) => {
      console.error(`[AgentSandboxManager] terminal stream error for "${name}":`, err);
      onEnd();
    });

    return {
      write: (param: string): void => {
        execSession.write(Buffer.from(param));
      },
      resize: (cols: number, rows: number): void => {
        execSession.resize(cols, rows);
      },
      execSession,
      abortController,
    };
  }

  // one agent session per workspace: concurrent callers (creation, gateway start, terminal) share the same start
  private async ensureAgentSession(
    workspaceId: string,
    sandboxName: string,
    gateway: string,
    resolveAgentCommand: () => Promise<string | undefined>,
  ): Promise<SandboxTerminalSession> {
    const existing = this.sandboxTerminals.get(workspaceId);
    if (existing) {
      return existing;
    }
    let starting = this.startingAgentSessions.get(workspaceId);
    if (!starting) {
      const start = { sandboxName, gateway, cancelled: false } as PendingAgentStart;
      start.promise = resolveAgentCommand()
        .then(agentCommand => this.startAgentSession(workspaceId, start, agentCommand))
        .finally(() => this.startingAgentSessions.delete(workspaceId));
      this.startingAgentSessions.set(workspaceId, start);
      starting = start;
    }
    return starting.promise;
  }

  private async resolveAgentCommand(sandbox: SandboxInfo): Promise<string | undefined> {
    const agentId = sandbox.labels?.[AGENT_LABEL];
    if (!agentId) {
      return undefined;
    }
    try {
      return (await this.agentRegistry.getAgent(agentId))?.command;
    } catch (err: unknown) {
      console.error(`Failed to resolve agent command for sandbox "${sandbox.id}":`, err);
      return undefined;
    }
  }

  private async startAgentSession(
    workspaceId: string,
    start: PendingAgentStart,
    agentCommand: string | undefined,
  ): Promise<SandboxTerminalSession> {
    const { sandboxName, gateway } = start;
    const screen = new HeadlessTerminal({
      allowProposedApi: true,
      scrollback:
        this.configurationRegistry
          .getConfiguration(TerminalSettings.SectionName)
          .get<number>(TerminalSettings.Scrollback) ?? DEFAULT_TERMINAL_SCROLLBACK,
    });
    const serializer = new SerializeAddon();
    screen.loadAddon(serializer);
    // created before the exec so that early output is not lost
    const clients = new Set<AgentTerminalClient>();
    const session: Partial<SandboxTerminalSession> = {
      sandboxName,
      gateway,
      screen,
      serializer,
      clients,
      ended: false,
    };
    let commandPending = !!agentCommand;
    let sawOutput = false;
    // the agent command is typed once the shell has printed something (i.e. is ready)
    const sendAgentCommand = (): void => {
      if (commandPending && sawOutput && session.write) {
        commandPending = false;
        session.write(`${agentCommand}\n`);
      }
    };
    let invocation: Awaited<ReturnType<AgentSandboxManager['shellInAgentWorkspace']>>;
    try {
      invocation = await this.shellInAgentWorkspace(
        sandboxName,
        gateway,
        (content: string) => {
          sawOutput = true;
          screen.write(content);
          for (const client of clients) client.onData(content);
          sendAgentCommand();
        },
        (error: string) => {
          for (const client of clients) client.onError?.(error);
        },
        () => {
          session.ended = true;
          if (this.sandboxTerminals.get(workspaceId) === session) {
            this.sandboxTerminals.delete(workspaceId);
          }
          screen.dispose();
          for (const client of clients) client.onEnd();
          clients.clear();
        },
      );
    } catch (err: unknown) {
      screen.dispose();
      throw err;
    }
    Object.assign(session, invocation, {
      resize: (cols: number, rows: number): void => {
        invocation.resize(cols, rows);
        screen.resize(cols, rows);
      },
    });
    const started = session as SandboxTerminalSession;
    if (start.cancelled) {
      // the sandbox was deleted or the manager disposed while the shell was starting
      this.closeSession(started);
      throw new Error(`agent session in sandbox "${sandboxName}" was cancelled`);
    }
    if (started.ended) {
      throw new Error(`agent session in sandbox "${sandboxName}" ended before it could be used`);
    }
    this.sandboxTerminals.set(workspaceId, started);
    sendAgentCommand();
    return started;
  }

  // replays the current screen to the client, then forwards live output until detached
  private attachClient(session: SandboxTerminalSession, client: AgentTerminalClient): AgentTerminalHandle {
    if (session.ended) {
      client.onEnd();
      return { write: (): void => {}, resize: (): void => {}, detach: (): void => {} };
    }
    // output received from now on is queued after the snapshot marker, so it is not part of the snapshot: buffer it
    let pending: string[] | undefined = [];
    let detached = false;
    const listener: AgentTerminalClient = {
      onData: content => (pending ? pending.push(content) : client.onData(content)),
      onError: error => client.onError?.(error),
      onEnd: () => client.onEnd(),
    };
    session.clients.add(listener);
    session.screen.write('', () => {
      // the write queue still flushes after the screen was disposed
      if (detached || session.ended) {
        return;
      }
      const snapshot = session.serializer.serialize();
      if (snapshot) {
        client.onData(snapshot);
      }
      for (const content of pending ?? []) client.onData(content);
      pending = undefined;
    });
    return {
      write: session.write,
      // last writer wins when the UI and a CLI are attached with different sizes
      resize: session.resize,
      detach: (): void => {
        detached = true;
        session.clients.delete(listener);
      },
    };
  }

  // attaches a non-renderer client to the agent session of a sandbox: replays the screen then forwards live output
  async attachAgentTerminal(
    sandboxName: string,
    gateway: string | undefined,
    client: AgentTerminalClient,
  ): Promise<AgentTerminalHandle> {
    const match = (await this.listOpenshellSandboxes())
      .flatMap(gw => gw.sandboxes.map(sandbox => ({ sandbox, gatewayName: gw.gateway.name })))
      .find(({ sandbox, gatewayName }) => sandbox.name === sandboxName && (!gateway || gatewayName === gateway));
    if (!match) {
      throw new Error(`sandbox "${sandboxName}" not found. Use "sandbox list" to see available sandboxes.`);
    }
    const { sandbox, gatewayName } = match;
    const session = await this.ensureAgentSession(sandbox.id, sandbox.name, gatewayName, () =>
      this.resolveAgentCommand(sandbox),
    );
    return this.attachClient(session, client);
  }

  private sendToRenderer(channel: string, ...args: unknown[]): void {
    if (!this.webContents.isDestroyed()) {
      this.webContents.send(channel, ...args);
    }
  }

  // attaches a renderer terminal (identified by its preload callback id) to the agent session of a sandbox
  private attachRendererTerminal(session: SandboxTerminalSession, callbackId: number, generation: number): void {
    // the request came from a renderer that has since reloaded: its callback id now belongs to another terminal
    if (generation !== this.rendererGeneration) {
      return;
    }
    // a renderer reload restarts callback ids from zero: an entry with this id belongs to a terminal that is gone
    this.rendererTerminals.get(callbackId)?.detach();
    this.rendererTerminals.delete(callbackId);
    if (session.ended) {
      this.sendToRenderer('agent-sandbox:terminal-onEnd', callbackId);
      return;
    }
    const handle = this.attachClient(session, {
      onData: content => this.sendToRenderer('agent-sandbox:terminal-onData', callbackId, content),
      onError: error => this.sendToRenderer('agent-sandbox:terminal-onError', callbackId, error),
      onEnd: () => {
        if (this.rendererTerminals.get(callbackId) === handle) {
          this.rendererTerminals.delete(callbackId);
        }
        this.sendToRenderer('agent-sandbox:terminal-onEnd', callbackId);
      },
    });
    this.rendererTerminals.set(callbackId, handle);
  }

  private detachRendererTerminals(): void {
    for (const handle of this.rendererTerminals.values()) {
      handle.detach();
    }
    this.rendererTerminals.clear();
  }

  // start agents of existing sandboxes (e.g. after an application restart) without waiting for a terminal
  private async startAgentSessions(): Promise<void> {
    const targets = (await this.listOpenshellSandboxes()).flatMap(({ gateway, sandboxes }) =>
      sandboxes
        .filter(sandbox => sandbox.phase === 'Ready' && sandbox.labels?.[AGENT_LABEL])
        .map(sandbox => ({ gateway, sandbox })),
    );
    await Promise.all(
      targets.map(({ gateway, sandbox }) =>
        this.ensureAgentSession(sandbox.id, sandbox.name, gateway.name, () => this.resolveAgentCommand(sandbox)).catch(
          (err: unknown) => {
            console.warn(`[AgentSandboxManager] unable to start agent in sandbox "${sandbox.name}":`, err);
          },
        ),
      ),
    );
  }

  private closeWorkspaceTerminals(sandboxName: string, gateway: string): void {
    for (const start of this.startingAgentSessions.values()) {
      if (start.sandboxName === sandboxName && start.gateway === gateway) {
        start.cancelled = true;
      }
    }
    for (const [workspaceId, session] of this.sandboxTerminals) {
      if (session.sandboxName === sandboxName && session.gateway === gateway) {
        this.closeSession(session);
        this.sandboxTerminals.delete(workspaceId);
      }
    }
  }

  private closeSession(session: SandboxTerminalSession): void {
    session.ended = true;
    try {
      session.execSession.close();
    } catch {
      /* already closed */
    }
    session.abortController.abort();
    session.screen.dispose();
  }

  init(): void {
    const runtimeConfiguration: IConfigurationNode = {
      id: `preferences.${AgentSandboxSettings.SectionName}`,
      title: 'Agent Sandbox',
      type: 'object',
      properties: {
        [`${AgentSandboxSettings.SectionName}.${AgentSandboxSettings.DefaultBaseImage}`]: {
          description: 'Image the agent and addons of a sandbox are built on when no project image is set.',
          type: 'string',
          default: /^FROM\s+(\S+)/m.exec(containerfile)?.[1],
        },
      },
    };
    this.configurationRegistry.registerConfigurations([runtimeConfiguration]);

    this.ipcHandle(
      'agent-sandbox:checkConfigExists',
      async (_listener: unknown, sourcePath: string): Promise<boolean> => {
        return this.checkWorkspaceConfigExists(sourcePath);
      },
    );

    this.ipcHandle(
      'agent-sandbox:checkGlobalConfigExists',
      async (_listener: unknown, gateway: string, name: string): Promise<boolean> => {
        return this.checkGlobalWorkspaceConfigExists(gateway, name);
      },
    );

    this.ipcHandle(
      'agent-sandbox:create',
      async (_listener: unknown, options: AgentSandboxCreateOptions): Promise<AgentSandboxId> => {
        return this.create(options);
      },
    );

    this.ipcHandle(
      'agent-sandbox:remove',
      async (_listener: unknown, id: string, gateway: string): Promise<AgentSandboxId> => {
        return this.remove(id, gateway);
      },
    );

    this.ipcHandle(
      'agent-sandbox:getConfiguration',
      async (_listener: unknown, id: string): Promise<AgentSandboxConfiguration> => {
        return this.getConfiguration(id);
      },
    );

    this.ipcHandle(
      'agent-sandbox:updateConfiguration',
      async (_listener: unknown, id: string, config: Partial<AgentSandboxConfiguration>): Promise<void> => {
        return this.updateConfiguration(id, config);
      },
    );

    this.ipcHandle(
      'agent-sandbox:updateSummary',
      async (_listener: unknown, id: string, update: Pick<AgentSandboxSummary, 'name'>): Promise<void> => {
        return this.updateSummary(id, update);
      },
    );

    this.ipcHandle('agent-sandbox:listOpenshellSandboxes', async (): Promise<GatewaySandboxes[]> => {
      return this.listOpenshellSandboxes();
    });

    this.ipcHandle('agent-sandbox:listOpenshellGateways', async (): Promise<GatewayInfo[]> => {
      return this.listOpenshellGateways();
    });

    this.ipcHandle('agent-sandbox:stopOpenshellGateway', async (_listener, name: string): Promise<void> => {
      return this.stopOpenshellGateway(name);
    });

    this.ipcHandle('agent-sandbox:startOpenshellGateway', async (_listener, name: string): Promise<void> => {
      return this.startOpenshellGateway(name);
    });

    this.ipcHandle('agent-sandbox:deleteOpenshellGateway', async (_listener, name: string): Promise<void> => {
      return this.deleteOpenshellGateway(name);
    });

    this.ipcHandle('agent-sandbox:getDefaultLocalGatewayDriver', async (): Promise<LocalGatewayDriver> => {
      return this.getDefaultLocalGatewayDriver();
    });

    this.ipcHandle(
      'agent-sandbox:createLocalGateway',
      async (_listener, options: CreateLocalGatewayOptions): Promise<GatewayInfo[]> => {
        return this.createLocalGateway(options);
      },
    );

    this.ipcHandle(
      'agent-sandbox:deleteOpenshellSandbox',
      async (_listener: unknown, name: string, gateway: string): Promise<void> => {
        return this.deleteOpenshellSandbox(name, gateway);
      },
    );

    this.ipcHandle(
      'agent-sandbox:startOpenshellSandbox',
      async (_listener: unknown, name: string, gateway: string): Promise<void> => {
        return this.startOpenshellSandbox(name, gateway);
      },
    );

    this.ipcHandle(
      'agent-sandbox:stopOpenshellSandbox',
      async (_listener: unknown, name: string, gateway: string): Promise<void> => {
        return this.stopOpenshellSandbox(name, gateway);
      },
    );

    this.ipcHandle(
      'agent-sandbox:terminal',
      async (_listener: unknown, id: string, onDataId: number, kind: 'agent' | 'shell' = 'agent'): Promise<number> => {
        const generation = this.rendererGeneration;
        const workspaces = await this.listOpenshellSandboxes();
        let workspace: SandboxInfo | undefined;
        let gatewayName: string | undefined;
        for (const gw of workspaces) {
          const found = gw.sandboxes.find(ws => ws.id === id);
          if (found) {
            workspace = found;
            gatewayName = gw.gateway.name;
            break;
          }
        }
        if (!workspace || !gatewayName) {
          throw new Error(`sandbox "${id}" not found. Use "sandbox list" to see available sandboxes.`);
        }

        if (kind === 'shell') {
          // a plain shell kept alongside the agent session (no agent command): it survives the terminal closing
          const shell = await this.ensureAgentSession(
            `${id}:shell`,
            workspace.name,
            gatewayName,
            async () => undefined,
          );
          this.attachRendererTerminal(shell, onDataId, generation);
          return onDataId;
        }

        // no running session (app restarted before the gateway was up or the shell exited): start the agent again
        const session = await this.ensureAgentSession(id, workspace.name, gatewayName, () =>
          this.resolveAgentCommand(workspace),
        );
        this.attachRendererTerminal(session, onDataId, generation);
        return onDataId;
      },
    );

    this.ipcHandle(
      'agent-sandbox:terminalSend',
      async (_listener: unknown, onDataId: number, content: string): Promise<void> => {
        this.rendererTerminals.get(onDataId)?.write(content);
      },
    );

    this.ipcHandle(
      'agent-sandbox:terminalResize',
      async (_listener: unknown, onDataId: number, width: number, height: number): Promise<void> => {
        this.rendererTerminals.get(onDataId)?.resize(width, height);
      },
    );

    // the renderer terminal went away: keep the agent running, only stop forwarding its output
    this.ipcHandle('agent-sandbox:terminalClose', async (_listener: unknown, onDataId: number): Promise<void> => {
      this.rendererTerminals.get(onDataId)?.detach();
      this.rendererTerminals.delete(onDataId);
    });

    // a renderer reload restarts callback ids from zero: drop every renderer attachment before it comes back
    // (only main-frame document navigations: subframes and in-page navigations keep the terminals attached)
    const onRendererNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
      if (details.isMainFrame && !details.isSameDocument) {
        this.rendererGeneration++;
        this.detachRendererTerminals();
      }
    };
    this.webContents.on('did-start-navigation', onRendererNavigation);
    this.disposables.push({
      dispose: (): void => {
        if (!this.webContents.isDestroyed()) {
          this.webContents.removeListener('did-start-navigation', onRendererNavigation);
        }
      },
    });

    this.disposables.push(
      this.openshellGateway.onDidGatewayStart(() => {
        this.openshellGatewayStateManager
          .refresh()
          .catch((err: unknown) => {
            console.warn(
              `[AgentSandboxManager] unable to refresh gateways after startup: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          })
          .then(() => this.startAgentSessions())
          .catch((err: unknown) => {
            console.warn('[AgentSandboxManager] unable to start agents after gateway startup:', err);
          });
        this.apiSender.send('agent-sandbox-update');
      }),
    );

    this.disposables.push(
      this.openshellGateway.onDidGatewayInitFailed(() => {
        this.openshellGatewayStateManager.refresh().catch((err: unknown) => {
          console.warn(
            `[AgentSandboxManager] unable to refresh gateways after startup failure: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }),
    );

    this.disposables.push(
      this.openshellGatewayStateManager.onDidUpdateGateways(() => {
        this.apiSender.send('agent-gateway-update');
      }),
    );

    this.disposables.push(
      this.openshellGatewayPoller.watch({
        label: 'sandboxes',
        list: gateway => this.listGatewaySandboxes(gateway),
        // only the fields the list displays: resource_version may change without a visible difference
        serialize: sandboxes => JSON.stringify(sandboxes.map(s => [s.id, s.name, s.phase, s.labels])),
        onChange: () => this.apiSender.send('agent-sandbox-update'),
      }),
    );
  }

  @preDestroy()
  dispose(): void {
    for (const start of this.startingAgentSessions.values()) {
      start.cancelled = true;
    }
    this.detachRendererTerminals();
    for (const session of this.sandboxTerminals.values()) {
      this.closeSession(session);
    }
    this.sandboxTerminals.clear();
    for (const disposable of this.disposables) disposable.dispose();
  }
}
