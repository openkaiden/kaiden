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

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import * as acp from '@agentclientprotocol/sdk';
import type { ExecInteractiveSession } from '@ai-openshell/sdk';
import { inject, injectable, preDestroy } from 'inversify';

import { AgentRegistry } from '/@/plugin/agent-registry.js';
import { Directories } from '/@/plugin/directories.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellSdkFileTransfer } from '/@/plugin/openshell-cli/openshell-sdk-file-transfer.js';
import { mapSdkSandboxRef } from '/@/plugin/openshell-cli/openshell-sdk-sandbox-mapper.js';
import { OpenshellWorkspaceDefaults } from '/@/plugin/openshell-cli/openshell-workspace-defaults.js';
import type {
  AcpAttachment,
  AcpElicitationResponseData,
  AcpFlowEvent,
  AcpFlowEventUpdate,
  AcpPermissionResponseData,
  AcpSessionConfigOption,
  AcpSessionCreateOptions,
  AcpSessionInfo,
  AcpSessionStatus,
  AcpUserResponse,
} from '/@api/acp-session-info.js';
import { ACP_PROMPT_TIMEOUT_SECONDS_DEFAULT, AcpSettings } from '/@api/acp-settings.js';
import type { AgentInfo } from '/@api/agent-info.js';
import { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import { IConfigurationRegistry } from '/@api/configuration/models.js';
import type { SandboxInfo } from '/@api/openshell-gateway-info.js';
import { AGENT_LABEL } from '/@api/openshell-gateway-info.js';

import { createAcpDebug } from './acp-debug.js';
import { PromptTimeoutError } from './acp-prompt-timeout-error.js';

const MAX_STDERR_LINES = 100;
const PTY_COLS = 65_535;
// Streamed changes are written to disk at most once per interval.
const SESSION_SAVE_INTERVAL_MS = 1_000;

// eslint-disable-next-line sonarjs/publicly-writable-directories
const ATTACHMENT_UPLOAD_DIR = '/sandbox/.kaiden-attachments';

const debugPty = createAcpDebug('pty');
const debugProtocol = createAcpDebug('protocol');
const debugLifecycle = createAcpDebug('lifecycle');

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface UploadedAttachment extends AcpAttachment {
  remotePath: string;
}

interface AcpSession {
  info: AcpSessionInfo;
  execSession: ExecInteractiveSession;
  abortController: AbortController;
  connection: acp.ClientSideConnection;
  acpSessionId?: string;
  events: AcpFlowEvent[];
  pendingRequests: Map<string, PendingRequest>;
  stderrLines: string[];
  messageTurn: number;
  connectionClosed: boolean;
  agentCommand: string[];
  gatewayName?: string;
  inactivityTimer?: ReturnType<typeof setTimeout>;
  promptTimeoutReject?: (err: Error) => void;
  promptTimeoutMs?: number;
}

@injectable()
export class AcpSessionManager {
  private sessions = new Map<string, AcpSession>();
  private renameLocks = new Map<string, Promise<void>>();
  private saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private saveQueues = new Map<string, Promise<void>>();

  constructor(
    @inject(ApiSenderType) private readonly apiSender: ApiSenderType,
    @inject(AgentRegistry) private readonly agentRegistry: AgentRegistry,
    @inject(Directories) private readonly directories: Directories,
    @inject(OpenshellSdkClientManager) private readonly sdkClientManager: OpenshellSdkClientManager,
    @inject(IConfigurationRegistry) private readonly configurationRegistry: IConfigurationRegistry,
    @inject(OpenshellSdkFileTransfer) private readonly sdkFileTransfer: OpenshellSdkFileTransfer,
  ) {}

  async init(): Promise<void> {
    await this.loadFromDisk();
    await this.validateSandboxes();
  }

  async resolveAgentCommand(
    options: AcpSessionCreateOptions,
    sandbox: SandboxInfo,
  ): Promise<{ agentInfo: AgentInfo; command: string[] }> {
    const agentId = options.agentId ?? sandbox.labels?.[AGENT_LABEL];
    if (!agentId) {
      throw new Error('No agent specified. Select an agent or use a sandbox that has an agent configured.');
    }

    const agentInfo = await this.agentRegistry.getAgent(agentId);
    if (!agentInfo) {
      throw new Error(`Agent "${agentId}" not found in the agent registry`);
    }
    if (!agentInfo.acp) {
      throw new Error(`Agent "${agentInfo.name}" does not support ACP`);
    }

    const command = [agentInfo.acp.command ?? agentInfo.command, ...agentInfo.acp.args];
    return { agentInfo, command };
  }

  private sdkSessionToStreams(
    execSession: ExecInteractiveSession,
    label: string,
    stderrLines: string[],
  ): { input: WritableStream<Uint8Array>; output: ReadableStream<Uint8Array> } {
    const input = new WritableStream<Uint8Array>({
      write(chunk): void {
        const buffer = Buffer.from(chunk);
        debugPty(`${label} >>> ${buffer}`);
        execSession.write(buffer);
      },
    });

    let outputController!: ReadableStreamDefaultController<Uint8Array>;
    const output = new ReadableStream<Uint8Array>({
      start(controller): void {
        outputController = controller;
      },
    });

    (async (): Promise<void> => {
      for await (const event of execSession.output) {
        if ('type' in event) {
          break;
        }
        if (event.stream === 'stdout') {
          debugPty(`${label} <<< ${event.data.toString().slice(0, 200)}`);
          outputController.enqueue(new Uint8Array(event.data));
        } else {
          const text = stripVTControlCharacters(event.data.toString().trim());
          if (text) {
            console.error(`[ACP ${label}] stderr: ${text}`);
            if (stderrLines.length >= MAX_STDERR_LINES) {
              stderrLines.shift();
            }
            stderrLines.push(text);
          }
        }
      }
      try {
        outputController.close();
      } catch {
        // already closed
      }
    })().catch((error: unknown) => {
      console.debug(`[ACP ${label}] output stream error:`, error);
      try {
        outputController.close();
      } catch {
        // already closed
        console.debug(`[ACP ${label}] output stream error: failed to close stream`);
      }
    });

    return { input, output };
  }

  // Returns the sandbox name, appending " (N)" when sessions with that name already exist.
  private nextSessionName(sandboxName: string): string {
    const existing = new Set([...this.sessions.values()].map(s => s.info.name));
    if (!existing.has(sandboxName)) {
      return sandboxName;
    }
    let n = 2;
    while (existing.has(`${sandboxName} (${n})`)) {
      n++;
    }
    return `${sandboxName} (${n})`;
  }

  async createSession(options: AcpSessionCreateOptions): Promise<AcpSessionInfo> {
    const { gatewayName } = options;
    const sandboxes = await this.#listSandboxes(gatewayName);
    const sandbox = sandboxes.find(s => s.name === options.sandboxName);
    if (!sandbox) {
      throw new Error(`Sandbox "${options.sandboxName}" not found`);
    }
    if (sandbox.phase !== 'Ready') {
      throw new Error(`Sandbox "${sandbox.name}" is not ready (phase: ${sandbox.phase})`);
    }

    const { agentInfo, command } = await this.resolveAgentCommand(options, sandbox);

    const sessionId = randomUUID();

    debugPty(`${sandbox.name} execInteractive: ${command.join(' ')}`);

    const abortController = new AbortController();
    const sdkClient = await this.sdkClientManager.getClient(gatewayName);
    const execSession = await sdkClient.sandbox.execInteractive(sandbox.name, command, {
      tty: false,
      cols: PTY_COLS,
      environment: { OPENCODE_ENABLE_QUESTION_TOOL: '1' },
      signal: abortController.signal,
    });

    const info: AcpSessionInfo = {
      id: sessionId,
      // Prompt-less sessions have no prompt to derive a title from, so name them
      // after the sandbox with a numeric suffix to tell sessions apart.
      name: options.prompt ? undefined : this.nextSessionName(sandbox.name),
      sandboxName: sandbox.name,
      sandboxId: sandbox.id,
      prompt: options.prompt ?? '',
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      agentId: agentInfo.id,
      agentName: agentInfo.name,
    };

    const events: AcpFlowEvent[] = [];
    const pendingRequests = new Map<string, PendingRequest>();
    const stderrLines: string[] = [];

    if (options.prompt) {
      events.push({
        kind: 'prompt',
        text: options.prompt,
        timestamp: Date.now(),
      });
    }

    const { input, output } = this.sdkSessionToStreams(execSession, sandbox.name, stderrLines);
    const stream = acp.ndJsonStream(input, output);

    const clientImpl = this.createClientImpl(sessionId);
    const connection = new acp.ClientSideConnection((_agent: acp.Agent) => clientImpl, stream);

    const session: AcpSession = {
      info,
      execSession,
      abortController,
      connection,
      events,
      pendingRequests,
      stderrLines,
      messageTurn: 0,
      connectionClosed: false,
      agentCommand: command,
      gatewayName,
    };

    this.sessions.set(sessionId, session);
    this.flushSave(sessionId).catch((err: unknown) => {
      console.error(`[ACP] Failed to persist session "${sessionId}":`, err);
    });

    execSession.done
      .then(exitCode => {
        debugPty(`${sandbox.name} process exited with code ${exitCode}`);
        const s = this.sessions.get(sessionId);
        if (s) {
          s.connectionClosed = true;
          if (s.info.status !== 'completed' && s.info.status !== 'cancelled' && s.info.status !== 'error') {
            this.updateSessionStatus(sessionId, exitCode === 0 ? 'completed' : 'error');
            if (exitCode !== 0) {
              this.setSessionError(s, new Error(`Process exited with code ${exitCode}`));
            }
          }
        }
      })
      .catch((err: unknown) => {
        debugPty(`${sandbox.name} exec error: ${err instanceof Error ? err.message : String(err)}`);
        const s = this.sessions.get(sessionId);
        if (s) {
          s.connectionClosed = true;
          if (s.info.status !== 'completed' && s.info.status !== 'cancelled' && s.info.status !== 'error') {
            this.updateSessionStatus(sessionId, 'error');
            this.setSessionError(s, err);
          }
        }
      });

    this.startAcpSession(sessionId, options.prompt).catch((err: unknown) => {
      console.error(`[ACP ${sandbox.name}] session start failed:`, err);
      this.updateSessionStatus(sessionId, 'error');
      const s = this.sessions.get(sessionId);
      if (s) {
        this.setSessionError(s, err);
      }
    });

    this.apiSender.send('acp-session-update');
    return info;
  }

  private async promptWithTimeout(session: AcpSession, params: acp.PromptRequest): Promise<acp.PromptResponse> {
    session.promptTimeoutMs = this.getPromptTimeoutMs();

    if (session.promptTimeoutMs <= 0) {
      return session.connection.prompt(params);
    }

    const timeoutPromise = new Promise<acp.PromptResponse>((_, reject) => {
      session.promptTimeoutReject = reject;
    });
    this.resetInactivityTimer(session);

    try {
      return await Promise.race([session.connection.prompt(params), timeoutPromise]);
    } catch (err) {
      if (err instanceof PromptTimeoutError) {
        // Fire-and-forget: awaiting a cancel on an already-hung agent could block indefinitely,
        // which would defeat the timeout we are enforcing here.
        session.connection.cancel({ sessionId: params.sessionId }).catch((cancelErr: unknown) => {
          console.error(
            `[ACP ${session.info.sandboxName}] cancel after timeout failed for session ${session.info.id}: ${cancelErr instanceof Error ? cancelErr.message : String(cancelErr)}`,
          );
        });
      }
      throw err;
    } finally {
      this.clearInactivityTimer(session);
    }
  }

  private getPromptTimeoutMs(): number {
    const config = this.configurationRegistry.getConfiguration(AcpSettings.SectionName);
    const seconds = config.get<number>(AcpSettings.PromptTimeoutSeconds, ACP_PROMPT_TIMEOUT_SECONDS_DEFAULT);
    return seconds * 1_000;
  }

  // The timeout message must win over stderr noise, so a PromptTimeoutError keeps its own
  // message; any other error falls back to the collected stderr then the error message.
  private setSessionError(session: AcpSession, err: unknown): void {
    if (err instanceof PromptTimeoutError) {
      session.info.error = err.message;
    } else {
      const stderrMsg = session.stderrLines.join(' ').trim();
      session.info.error = stderrMsg || (err instanceof Error ? err.message : String(err));
    }
  }

  private resetInactivityTimer(session: AcpSession): void {
    if (session.inactivityTimer !== undefined) {
      clearTimeout(session.inactivityTimer);
      session.inactivityTimer = undefined;
    }
    if (!session.promptTimeoutReject || !session.promptTimeoutMs || session.pendingRequests.size > 0) {
      return;
    }
    const timeoutMs = session.promptTimeoutMs;
    session.inactivityTimer = setTimeout(() => {
      session.promptTimeoutReject?.(
        new PromptTimeoutError(`Prompt timed out after ${timeoutMs / 1_000} seconds with no activity from the agent`),
      );
    }, timeoutMs);
  }

  private pauseInactivityTimer(session: AcpSession): void {
    if (session.inactivityTimer !== undefined) {
      clearTimeout(session.inactivityTimer);
      session.inactivityTimer = undefined;
    }
  }

  private clearInactivityTimer(session: AcpSession): void {
    this.pauseInactivityTimer(session);
    session.promptTimeoutReject = undefined;
    session.promptTimeoutMs = undefined;
  }

  private async startAcpSession(sessionId: string, prompt?: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    debugProtocol('initializing connection...');
    const initResult = await session.connection.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {
        // let the agent read/write files through the agent
        fs: { readTextFile: false, writeTextFile: false },
      },
    });
    debugProtocol(`initialized: protocol v${initResult.protocolVersion}`);

    debugProtocol('creating new session...');
    const newSession = await session.connection.newSession({
      cwd: '/sandbox',
      mcpServers: [],
    });
    debugProtocol(`session created: ${newSession.sessionId}, keys: ${Object.keys(newSession).join(',')}`);

    session.acpSessionId = newSession.sessionId;
    if (newSession.modes) {
      session.info.availableModes = newSession.modes.availableModes.map(m => ({
        modeId: m.id,
        name: m.name,
        description: m.description ?? undefined,
      }));
      session.info.currentModeId = newSession.modes.currentModeId;
    }
    if (newSession.configOptions) {
      session.info.configOptions = this.mapConfigOptions(newSession.configOptions);
      debugProtocol(`configOptions: ${newSession.configOptions.length} options received`);
    }
    this.extractModels(session, newSession);

    if (!prompt) {
      this.updateSessionStatus(sessionId, 'idle');
      return;
    }

    this.updateSessionStatus(sessionId, 'running');

    debugProtocol(`sending prompt: ${prompt}`);
    const result = await this.promptWithTimeout(session, {
      sessionId: newSession.sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
    debugProtocol(`prompt completed: stopReason=${result.stopReason}`);

    if (result.stopReason === 'end_turn' || result.stopReason === 'cancelled') {
      this.updateSessionStatus(sessionId, 'completed');
    }
  }

  private createClientImpl(sessionId: string): acp.Client {
    return {
      sessionUpdate: async (params: acp.SessionNotification): Promise<void> => {
        this.handleSessionUpdate(sessionId, params);
      },
      requestPermission: async (params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> => {
        return this.handlePermissionRequest(sessionId, params);
      },
      readTextFile: async (_params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse> => {
        return { content: '' };
      },
      writeTextFile: async (_params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> => {
        return {};
      },
    };
  }

  protected handleSessionUpdate(sessionId: string, params: acp.SessionNotification): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Reset inactivity timer on any activity from the agent
    this.resetInactivityTimer(session);

    const update = params.update;
    debugProtocol(`sessionUpdate: ${update.sessionUpdate}`, JSON.stringify(update).slice(0, 200));
    let flowEvent: AcpFlowEvent | undefined;

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (update.content.type === 'text') {
          const currentTurn = session.messageTurn;
          const existing = session.events.findLast(
            (e): e is Extract<AcpFlowEvent, { kind: 'agent_message' }> =>
              e.kind === 'agent_message' && e.messageId === (update.messageId ?? undefined) && e.turn === currentTurn,
          );
          if (existing) {
            existing.text += update.content.text;
            this.emitEvent(sessionId, existing);
            return;
          }
          flowEvent = {
            kind: 'agent_message',
            text: update.content.text,
            messageId: update.messageId ?? undefined,
            turn: currentTurn,
            timestamp: Date.now(),
          };
        } else if ((update.content as { type: string }).type === 'thinking') {
          const thinkingContent = update.content as unknown as { type: 'thinking'; thinking: string };
          const existing = session.events.findLast(
            (e): e is Extract<AcpFlowEvent, { kind: 'thinking' }> =>
              e.kind === 'thinking' && e.messageId === (update.messageId ?? undefined),
          );
          if (existing) {
            existing.text += thinkingContent.thinking;
            this.emitEvent(sessionId, existing);
            return;
          }
          flowEvent = {
            kind: 'thinking',
            text: thinkingContent.thinking,
            messageId: update.messageId ?? undefined,
            timestamp: Date.now(),
          };
        }
        break;
      }
      case 'tool_call': {
        const toolStatus = update.status;
        const toolMeta = (update as unknown as { _meta?: { claudeCode?: { toolName?: string } } })._meta;
        const existingToolCall = session.events.find(
          (e): e is Extract<AcpFlowEvent, { kind: 'tool_call' }> =>
            e.kind === 'tool_call' && e.toolCallId === update.toolCallId,
        );
        if (existingToolCall) {
          existingToolCall.title = update.title;
          if (toolStatus) {
            existingToolCall.status =
              toolStatus === 'completed' ? 'completed' : toolStatus === 'failed' ? 'error' : 'running';
          }
          if (toolMeta?.claudeCode?.toolName) existingToolCall.toolName = toolMeta.claudeCode.toolName;
          this.emitEvent(sessionId, existingToolCall);
          return;
        }
        flowEvent = {
          kind: 'tool_call',
          toolCallId: update.toolCallId,
          title: update.title,
          toolName: toolMeta?.claudeCode?.toolName,
          status: toolStatus === 'completed' ? 'completed' : toolStatus === 'failed' ? 'error' : 'running',
          timestamp: Date.now(),
        };
        break;
      }
      case 'tool_call_update': {
        const existing = session.events.find(
          (e): e is Extract<AcpFlowEvent, { kind: 'tool_call' }> =>
            e.kind === 'tool_call' && e.toolCallId === update.toolCallId,
        );
        if (existing) {
          const updatedStatus = update.status;
          if (updatedStatus) {
            existing.status =
              updatedStatus === 'completed' ? 'completed' : updatedStatus === 'failed' ? 'error' : 'running';
          }
          if (updatedStatus === 'completed' || updatedStatus === 'failed') {
            session.messageTurn++;
          }
          if (update.title) {
            existing.title = update.title;
          }
          const rawUpdate = update as unknown as {
            _meta?: { claudeCode?: { toolName?: string } };
            rawInput?: { command?: string; description?: string };
            content?: { type: string; content: { type: string; text: string } }[];
          };
          if (rawUpdate._meta?.claudeCode?.toolName && !existing.toolName) {
            existing.toolName = rawUpdate._meta.claudeCode.toolName;
          }
          if (rawUpdate.rawInput?.command) {
            existing.command = rawUpdate.rawInput.command;
          }
          if (rawUpdate.rawInput?.description) {
            existing.description = rawUpdate.rawInput.description;
          }
          if (rawUpdate.content) {
            existing.content = rawUpdate.content
              .filter(c => c.content?.type === 'text')
              .map(c => c.content.text)
              .join('\n');
          }
          this.emitEvent(sessionId, existing);
          return;
        }
        break;
      }
      case 'plan': {
        flowEvent = {
          kind: 'plan',
          steps: update.entries.map(entry => ({
            title: entry.content,
            state:
              entry.status === 'completed'
                ? ('done' as const)
                : entry.status === 'in_progress'
                  ? ('running' as const)
                  : ('queued' as const),
          })),
          progress: 0,
          timestamp: Date.now(),
        };
        const plan = flowEvent as Extract<AcpFlowEvent, { kind: 'plan' }>;
        const doneCount = plan.steps.filter(s => s.state === 'done').length;
        plan.progress = plan.steps.length > 0 ? Math.round((doneCount / plan.steps.length) * 100) : 0;
        break;
      }
      case 'usage_update': {
        session.info.contextUsed = update.used;
        session.info.contextSize = update.size;
        if (update.cost) {
          flowEvent = {
            kind: 'cost_update',
            cost: {
              inputTokens: 0,
              outputTokens: 0,
              totalCost: update.cost.amount,
              currency: update.cost.currency,
            },
            timestamp: Date.now(),
          };
          session.info.cost = (flowEvent as Extract<AcpFlowEvent, { kind: 'cost_update' }>).cost;
        }
        session.info.updatedAt = Date.now();
        this.apiSender.send('acp-session-update');
        break;
      }
      case 'current_mode_update': {
        const modeUpdate = update as unknown as { currentModeId: string };
        session.info.currentModeId = modeUpdate.currentModeId;
        session.info.updatedAt = Date.now();
        this.apiSender.send('acp-session-update');
        return;
      }
      case 'config_option_update': {
        const configUpdate = update as unknown as { configOptions: acp.SessionConfigOption[] };
        session.info.configOptions = this.mapConfigOptions(configUpdate.configOptions);
        session.info.updatedAt = Date.now();
        this.apiSender.send('acp-session-update');
        return;
      }
      case 'available_commands_update': {
        const cmds = (
          update as unknown as {
            availableCommands: Array<{ name: string; description: string; input?: { hint: string } | null }>;
          }
        ).availableCommands;
        session.info.availableCommands = cmds.map(c => ({
          name: c.name,
          description: c.description,
          inputHint: c.input?.hint,
        }));
        session.info.updatedAt = Date.now();
        this.apiSender.send('acp-session-update');
        return;
      }
      default: {
        const rawUpdate = update as {
          sessionUpdate: string;
          content?: { type: string; text: string };
          messageId?: string | null;
        };
        if (rawUpdate.sessionUpdate === 'agent_thought_chunk' && rawUpdate.content?.type === 'text') {
          const lastEvent = session.events.at(-1);
          const existing = lastEvent?.kind === 'thinking' ? lastEvent : undefined;
          if (existing) {
            existing.text += rawUpdate.content.text;
            this.emitEvent(sessionId, existing);
            return;
          }
          flowEvent = {
            kind: 'thinking',
            text: rawUpdate.content.text,
            messageId: rawUpdate.messageId ?? undefined,
            timestamp: Date.now(),
          };
        }
        break;
      }
    }

    if (flowEvent) {
      session.events.push(flowEvent);
      session.info.updatedAt = Date.now();
      this.emitEvent(sessionId, flowEvent);
    }
  }

  protected async handlePermissionRequest(
    sessionId: string,
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    const requestId = randomUUID();
    const previousStatus = session.info.status;
    this.updateSessionStatus(sessionId, 'waiting_input');
    this.pauseInactivityTimer(session);

    const toolCallId = params.toolCall.toolCallId;
    const permissionData = {
      requestId,
      options: params.options.map(opt => ({
        name: opt.name,
        kind: opt.kind,
        optionId: opt.optionId,
      })),
      resolved: false,
    };

    let toolCallEvent = session.events.find(
      (e): e is Extract<AcpFlowEvent, { kind: 'tool_call' }> => e.kind === 'tool_call' && e.toolCallId === toolCallId,
    );

    if (toolCallEvent) {
      toolCallEvent.permissionRequest = permissionData;
      this.emitEvent(sessionId, toolCallEvent);
    } else {
      toolCallEvent = {
        kind: 'tool_call',
        toolCallId,
        title: params.toolCall.title ?? 'Permission required',
        status: 'running',
        timestamp: Date.now(),
        permissionRequest: permissionData,
      };
      session.events.push(toolCallEvent);
      this.emitEvent(sessionId, toolCallEvent);
    }

    const targetEvent = toolCallEvent;

    return new Promise<acp.RequestPermissionResponse>((resolve, reject) => {
      session.pendingRequests.set(requestId, {
        resolve: (value: unknown) => {
          if (targetEvent.permissionRequest) {
            targetEvent.permissionRequest.resolved = true;
            targetEvent.permissionRequest.selectedOptionId = (value as AcpPermissionResponseData).optionId;
            this.emitEvent(sessionId, targetEvent);
          }
          this.updateSessionStatus(sessionId, previousStatus === 'idle' ? 'running' : previousStatus);
          resolve({
            outcome: {
              outcome: 'selected',
              optionId: (value as AcpPermissionResponseData).optionId,
            },
          });
        },
        reject,
      });
    });
  }

  respondToRequest(response: AcpUserResponse): void {
    const session = this.sessions.get(response.sessionId);
    if (!session) {
      throw new Error(`Session "${response.sessionId}" not found`);
    }

    const pending = session.pendingRequests.get(response.requestId);
    if (!pending) {
      throw new Error(`No pending request "${response.requestId}" in session "${response.sessionId}"`);
    }

    session.pendingRequests.delete(response.requestId);

    if (response.type === 'permission') {
      pending.resolve(response.data as AcpPermissionResponseData);
    } else if (response.type === 'elicitation') {
      pending.resolve(response.data as AcpElicitationResponseData);
    }

    // Resume inactivity timer if all pending requests are resolved
    if (session.pendingRequests.size === 0) {
      this.resetInactivityTimer(session);
    }
  }

  private async reconnectSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    debugLifecycle(`${session.info.sandboxName} reconnecting...`);

    if (!session.agentCommand.length && session.info.agentId) {
      const agentInfo = await this.agentRegistry.getAgent(session.info.agentId);
      if (agentInfo?.acp) {
        session.agentCommand = [agentInfo.command, ...agentInfo.acp.args];
      }
    }
    if (!session.agentCommand.length) {
      throw new Error(`Cannot reconnect session "${sessionId}": agent command is unknown`);
    }
    const gatewayName = this.getSessionGateway(session);

    this.closeExecSession(session);

    debugPty(`${session.info.sandboxName} reconnecting via execInteractive: ${session.agentCommand.join(' ')}`);

    const abortController = new AbortController();
    const sdkClient = await this.sdkClientManager.getClient(gatewayName);
    const execSession = await sdkClient.sandbox.execInteractive(session.info.sandboxName, session.agentCommand, {
      tty: false,
      cols: PTY_COLS,
      environment: { OPENCODE_ENABLE_QUESTION_TOOL: '1' },
      signal: abortController.signal,
    });

    session.stderrLines.length = 0;

    const { input, output } = this.sdkSessionToStreams(execSession, session.info.sandboxName, session.stderrLines);
    const stream = acp.ndJsonStream(input, output);
    const clientImpl = this.createClientImpl(sessionId);
    const connection = new acp.ClientSideConnection((_agent: acp.Agent) => clientImpl, stream);

    session.execSession = execSession;
    session.abortController = abortController;
    session.connection = connection;
    session.connectionClosed = false;

    execSession.done
      .then(exitCode => {
        debugPty(`${session.info.sandboxName} process exited with code ${exitCode}`);
        const s = this.sessions.get(sessionId);
        if (s) {
          s.connectionClosed = true;
          if (s.info.status !== 'completed' && s.info.status !== 'cancelled' && s.info.status !== 'error') {
            this.updateSessionStatus(sessionId, exitCode === 0 ? 'completed' : 'error');
            if (exitCode !== 0) {
              this.setSessionError(s, new Error(`Process exited with code ${exitCode}`));
            }
          }
        }
      })
      .catch((err: unknown) => {
        debugPty(`${session.info.sandboxName} exec error: ${err instanceof Error ? err.message : String(err)}`);
        const s = this.sessions.get(sessionId);
        if (s) {
          s.connectionClosed = true;
          if (s.info.status !== 'completed' && s.info.status !== 'cancelled' && s.info.status !== 'error') {
            this.updateSessionStatus(sessionId, 'error');
            this.setSessionError(s, err);
          }
        }
      });

    const initResult = await connection.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
      },
    });
    debugProtocol(`${session.info.sandboxName} reconnected: protocol v${initResult.protocolVersion}`);

    const canResume = !!initResult.agentCapabilities?.sessionCapabilities?.resume;

    if (canResume && session.acpSessionId) {
      debugProtocol(`${session.info.sandboxName} resuming session: ${session.acpSessionId}`);
      const resumeResult = await connection.resumeSession({
        sessionId: session.acpSessionId,
        cwd: '/sandbox',
      });
      if (resumeResult.configOptions) {
        session.info.configOptions = this.mapConfigOptions(resumeResult.configOptions);
      }
      this.extractModels(session, resumeResult);
    } else {
      const newSession = await connection.newSession({
        cwd: '/sandbox',
        mcpServers: [],
      });
      debugProtocol(`${session.info.sandboxName} new session: ${newSession.sessionId}`);
      session.acpSessionId = newSession.sessionId;
      if (newSession.modes) {
        session.info.availableModes = newSession.modes.availableModes.map(m => ({
          modeId: m.id,
          name: m.name,
          description: m.description ?? undefined,
        }));
        session.info.currentModeId = newSession.modes.currentModeId;
      }
      if (newSession.configOptions) {
        session.info.configOptions = this.mapConfigOptions(newSession.configOptions);
      }
      this.extractModels(session, newSession);
    }
  }

  async sendFollowUp(sessionId: string, prompt: string, attachments?: AcpAttachment[]): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const gatewayName = this.getSessionGateway(session);
    if (!session.info.sandboxId) {
      throw new Error(`Sandbox "${session.info.sandboxName}" no longer exists`);
    }
    if (!session.acpSessionId && !session.connectionClosed) {
      throw new Error(`Session "${sessionId}" not initialized`);
    }

    session.messageTurn++;
    session.events.push({
      kind: 'prompt',
      text: prompt,
      attachments: attachments?.map(a => ({ fileName: a.fileName, mimeType: a.mimeType })),
      timestamp: Date.now(),
    });
    this.emitEvent(sessionId, session.events[session.events.length - 1]!);
    this.updateSessionStatus(sessionId, 'running');

    if (session.connectionClosed) {
      await this.reconnectSession(sessionId);
    }

    if (!session.acpSessionId) {
      throw new Error(`Session "${sessionId}" not initialized after reconnection`);
    }

    let contentBlocks: acp.ContentBlock[];
    try {
      const uploadedAttachments = await this.uploadAttachments(session.info.sandboxName, attachments, gatewayName);
      contentBlocks = this.buildContentBlocks(prompt, uploadedAttachments);
    } catch (err: unknown) {
      console.error(`[ACP ${session.info.sandboxName}] attachment upload failed:`, err);
      this.updateSessionStatus(sessionId, 'error');
      session.info.error = err instanceof Error ? err.message : String(err);
      throw err;
    }

    try {
      const result = await this.promptWithTimeout(session, {
        sessionId: session.acpSessionId,
        prompt: contentBlocks,
      });

      if (result.stopReason === 'end_turn' || result.stopReason === 'cancelled') {
        this.updateSessionStatus(sessionId, 'completed');
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message.toLowerCase().includes('connection closed')) {
        debugLifecycle(`${session.info.sandboxName} connection died during prompt, reconnecting...`);
        await this.reconnectSession(sessionId);
        try {
          if (!session.acpSessionId) {
            throw new Error(`no ACP session id after reconnecting session ${sessionId}`);
          }
          const result = await this.promptWithTimeout(session, {
            sessionId: session.acpSessionId,
            prompt: contentBlocks,
          });
          if (result.stopReason === 'end_turn' || result.stopReason === 'cancelled') {
            this.updateSessionStatus(sessionId, 'completed');
          }
          return;
        } catch (retryErr: unknown) {
          console.error(`[ACP ${session.info.sandboxName}] follow-up after reconnect failed:`, retryErr);
          this.updateSessionStatus(sessionId, 'error');
          this.setSessionError(session, retryErr);
          throw retryErr;
        }
      }
      console.error(`[ACP ${session.info.sandboxName}] follow-up failed:`, err);
      this.updateSessionStatus(sessionId, 'error');
      this.setSessionError(session, err);
      throw err;
    }
  }

  private async uploadAttachments(
    sandboxName: string,
    attachments: AcpAttachment[] | undefined,
    gatewayName: string,
  ): Promise<UploadedAttachment[] | undefined> {
    if (!attachments?.length) return undefined;

    const results: UploadedAttachment[] = [];
    for (const attachment of attachments) {
      const destDir = `${ATTACHMENT_UPLOAD_DIR}/${randomUUID()}/`;
      await this.sdkFileTransfer.uploadToSandbox(sandboxName, attachment.filePath, destDir, gatewayName);
      const remotePath = `${destDir}${basename(attachment.filePath)}`;
      results.push({ ...attachment, remotePath });
    }
    return results;
  }

  private buildContentBlocks(text: string, attachments?: UploadedAttachment[]): acp.ContentBlock[] {
    const blocks: acp.ContentBlock[] = [];

    if (attachments) {
      for (const attachment of attachments) {
        blocks.push({
          type: 'resource_link',
          uri: pathToFileURL(attachment.remotePath).href,
          name: attachment.fileName,
          mimeType: attachment.mimeType,
        });
      }
    }

    blocks.push({ type: 'text', text });
    return blocks;
  }

  private extractModels(session: AcpSession, newSessionResponse: unknown): void {
    const raw = newSessionResponse as {
      models?: {
        availableModels?: Array<{ modelId?: string; id?: string; name: string; description?: string | null }>;
        currentModelId?: string;
      };
    };
    if (raw.models) {
      session.info.availableModels = raw.models.availableModels?.map(m => ({
        modelId: m.modelId ?? m.id ?? m.name,
        name: m.name,
        description: m.description ?? undefined,
      }));
      session.info.currentModelId = raw.models.currentModelId;
      debugProtocol(
        `models: ${session.info.availableModels?.length ?? 0} available, current=${session.info.currentModelId}`,
      );
    }
  }

  async setSessionModel(sessionId: string, modelId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.acpSessionId) {
      throw new Error(`Session "${sessionId}" not found or not initialized`);
    }

    const conn = (
      session.connection as unknown as {
        connection: { sendRequest: (method: string, params: unknown) => Promise<unknown> };
      }
    ).connection;
    await conn.sendRequest('session/set_model', {
      sessionId: session.acpSessionId,
      modelId,
    });

    session.info.currentModelId = modelId;
    this.resetContextUsageData(session);
    session.info.updatedAt = Date.now();
    this.apiSender.send('acp-session-update');
    this.flushSave(sessionId).catch((err: unknown) => {
      console.error(`[ACP] Failed to persist session "${sessionId}":`, err);
    });
  }

  async setSessionMode(sessionId: string, modeId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.acpSessionId) {
      throw new Error(`Session "${sessionId}" not found or not initialized`);
    }

    await session.connection.setSessionMode({
      sessionId: session.acpSessionId,
      modeId,
    });

    session.info.currentModeId = modeId;
    session.info.updatedAt = Date.now();
    this.apiSender.send('acp-session-update');
  }

  async setSessionConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.acpSessionId) {
      throw new Error(`Session "${sessionId}" not found or not initialized`);
    }

    const isModelOption = session.info.configOptions?.some(opt => opt.id === configId && opt.category === 'model');

    const params =
      typeof value === 'boolean'
        ? { sessionId: session.acpSessionId, configId, type: 'boolean' as const, value }
        : { sessionId: session.acpSessionId, configId, value };

    const response = await session.connection.setSessionConfigOption(params);
    session.info.configOptions = this.mapConfigOptions(response.configOptions);

    if (isModelOption) {
      this.resetContextUsageData(session);
    }

    session.info.updatedAt = Date.now();
    this.apiSender.send('acp-session-update');
    this.flushSave(sessionId).catch((err: unknown) => {
      console.error(`[ACP] Failed to persist session "${sessionId}":`, err);
    });
  }

  private resetContextUsageData(session: AcpSession): void {
    session.info.contextUsed = undefined;
    session.info.contextSize = undefined;
  }

  private mapConfigOptions(sdkOptions: acp.SessionConfigOption[]): AcpSessionConfigOption[] {
    return sdkOptions.map(opt => {
      const base = {
        id: opt.id,
        name: opt.name,
        category: opt.category ?? undefined,
        description: opt.description ?? undefined,
        type: opt.type,
      };
      if (opt.type === 'select') {
        const isGrouped = opt.options.length > 0 && 'group' in opt.options[0]!;
        const mappedOptions = isGrouped
          ? (opt.options as acp.SessionConfigSelectGroup[]).map(g => ({
              group: g.group,
              name: g.name,
              options: g.options.map(o => ({
                value: o.value,
                name: o.name,
                description: o.description ?? undefined,
              })),
            }))
          : (opt.options as acp.SessionConfigSelectOption[]).map(o => ({
              value: o.value,
              name: o.name,
              description: o.description ?? undefined,
            }));
        return {
          ...base,
          type: opt.type,
          currentValue: opt.currentValue,
          options: mappedOptions,
        };
      }
      return { ...base, type: opt.type, currentValue: opt.currentValue };
    });
  }

  async renameSession(sessionId: string, name: string): Promise<void> {
    const previous = this.renameLocks.get(sessionId) ?? Promise.resolve();
    const task = previous.then(async () => {
      const session = this.sessions.get(sessionId);
      if (!session) {
        throw new Error(`Session "${sessionId}" not found`);
      }
      const previousName = session.info.name;
      const previousUpdatedAt = session.info.updatedAt;
      session.info.name = name;
      session.info.updatedAt = Date.now();
      try {
        await this.flushSave(sessionId);
      } catch (err: unknown) {
        session.info.name = previousName;
        session.info.updatedAt = previousUpdatedAt;
        throw err;
      }
      this.apiSender.send('acp-session-update');
    });
    this.renameLocks.set(
      sessionId,
      task.catch(() => {}),
    );
    return task;
  }

  async listSessions(): Promise<AcpSessionInfo[]> {
    await this.validateSandboxes();
    return Array.from(this.sessions.values()).map(s => ({ ...s.info }));
  }

  getSessionEvents(sessionId: string): AcpFlowEvent[] {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    return [...session.events];
  }

  async stopPrompt(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session?.acpSessionId) {
      throw new Error(`Session "${sessionId}" not found or not initialized`);
    }

    await session.connection.cancel({ sessionId: session.acpSessionId });
  }

  cancelSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    // Clear the inactivity timer first: otherwise a timeout could fire during cancellation
    // and overwrite the 'cancelled' status with 'error'.
    this.clearInactivityTimer(session);

    for (const [, pending] of session.pendingRequests) {
      pending.reject(new Error('Session cancelled'));
    }
    session.pendingRequests.clear();

    if (session.acpSessionId && session.connection) {
      session.connection.cancel({ sessionId: session.acpSessionId }).catch(() => {});
    }

    this.closeExecSession(session);
    this.updateSessionStatus(sessionId, 'cancelled');
  }

  async deleteSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    this.clearInactivityTimer(session);

    for (const [, pending] of session.pendingRequests) {
      pending.reject(new Error('Session deleted'));
    }
    session.pendingRequests.clear();

    if (session.acpSessionId && !session.connectionClosed && session.connection) {
      try {
        await session.connection.closeSession({ sessionId: session.acpSessionId });
      } catch {
        // best effort
      }
    }

    this.closeExecSession(session);

    this.sessions.delete(sessionId);
    // A write still in flight would recreate the file after its removal.
    this.cancelScheduledSave(sessionId);
    await this.saveQueues.get(sessionId);
    this.saveQueues.delete(sessionId);
    await this.removeFromDisk(sessionId);
    this.apiSender.send('acp-session-update');
  }

  private closeExecSession(session: AcpSession): void {
    try {
      session.execSession.close();
    } catch {
      // already closed
    }
    session.abortController.abort();
  }

  private updateSessionStatus(sessionId: string, status: AcpSessionStatus): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const previousStatus = session.info.status;
    session.info.status = status;
    session.info.updatedAt = Date.now();

    if (status === 'completed' || status === 'cancelled' || status === 'error') {
      session.events.forEach((event, index) => {
        if (event.kind === 'tool_call' && event.status === 'running') {
          event.status = 'completed';
          this.sendEventUpdate(sessionId, index, event);
        }
      });
    }

    if (previousStatus !== status) {
      const statusEvent: AcpFlowEvent = {
        kind: 'status_change',
        from: previousStatus,
        to: status,
        timestamp: Date.now(),
      };
      session.events.push(statusEvent);
      this.sendEventUpdate(sessionId, session.events.length - 1, statusEvent);
    }

    this.apiSender.send('acp-session-update');
    // Status changes mark turn boundaries (turn end, stop, error): persist immediately.
    this.flushSave(sessionId).catch((err: unknown) => {
      console.error(`[ACP] Failed to persist session "${sessionId}":`, err);
    });
  }

  // Sends only the changed event to the renderer and coalesces the disk write,
  // so streaming chunks neither resend the full history nor rewrite the session file each time.
  private emitEvent(sessionId: string, event: AcpFlowEvent): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const index = session.events.lastIndexOf(event);
    if (index === -1) return;
    this.sendEventUpdate(sessionId, index, event);
    this.scheduleSave(sessionId);
  }

  private sendEventUpdate(sessionId: string, index: number, event: AcpFlowEvent): void {
    const update: AcpFlowEventUpdate = { sessionId, index, event };
    this.apiSender.send('acp-session-event', update);
  }

  @preDestroy()
  async dispose(): Promise<void> {
    // Flush changes still waiting for the throttled write so nothing is lost on quit.
    const pendingSaves = [...this.saveTimers.keys()].map(sessionId => this.flushSave(sessionId));
    for (const [, session] of this.sessions) {
      this.clearInactivityTimer(session);
      for (const [, pending] of session.pendingRequests) {
        pending.reject(new Error('Manager disposing'));
      }
      this.closeExecSession(session);
    }
    this.sessions.clear();
    const results = await Promise.allSettled(pendingSaves);
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('[ACP] Failed to persist session while disposing:', result.reason);
      }
    }
  }

  private async loadFromDisk(): Promise<void> {
    const dir = this.directories.getAcpSessionsDirectory();
    if (!existsSync(dir)) {
      return;
    }
    const entries = await readdir(dir);
    for (const entry of entries) {
      if (!entry.endsWith('.json')) {
        continue;
      }
      try {
        const raw = await readFile(join(dir, entry), 'utf-8');
        const data = JSON.parse(raw) as {
          info: AcpSessionInfo;
          events: AcpFlowEvent[];
          acpSessionId?: string;
          agentCommand?: string[];
          gatewayName?: string;
        };
        const info = data.info;

        if (info.status !== 'completed' && info.status !== 'cancelled' && info.status !== 'error') {
          info.status = 'completed';
          info.updatedAt = Date.now();
        }

        const events = data.events ?? [];

        // Mark any unresolved permission requests as expired so the UI
        // shows them as inactive instead of rendering dead buttons.
        for (const event of events) {
          if (event.kind === 'tool_call' && event.permissionRequest && !event.permissionRequest.resolved) {
            event.permissionRequest.resolved = true;
            event.permissionRequest.expired = true;
          }
        }

        const maxTurn = events.reduce(
          (max, e) => ('turn' in e && typeof e.turn === 'number' && e.turn > max ? e.turn : max),
          -1,
        );
        const session: AcpSession = {
          info,
          execSession: undefined!,
          abortController: new AbortController(),
          connection: undefined!,
          acpSessionId: data.acpSessionId,
          events,
          pendingRequests: new Map(),
          stderrLines: [],
          messageTurn: maxTurn + 1,
          connectionClosed: true,
          agentCommand: data.agentCommand ?? [],
          gatewayName: data.gatewayName,
        };
        this.sessions.set(info.id, session);
      } catch (e: unknown) {
        console.error(`Failed to load ACP session file "${entry}"`, e);
      }
    }
  }

  private async validateSandboxes(): Promise<void> {
    if (this.sessions.size === 0) return;
    const sessionsByGateway = Map.groupBy(this.sessions.values(), session => session.gatewayName);
    await Promise.all(
      Array.from(sessionsByGateway, async ([gatewayName, sessions]) => {
        if (!gatewayName) {
          for (const session of sessions) {
            session.info.sandboxId = undefined;
          }
          return;
        }
        try {
          const sandboxes = await this.#listSandboxes(gatewayName);
          const readySandboxes = new Map(sandboxes.filter(s => s.phase === 'Ready').map(s => [s.name, s.id]));
          for (const session of sessions) {
            session.info.sandboxId = readySandboxes.get(session.info.sandboxName);
          }
        } catch (err: unknown) {
          // Gateway may be unavailable — keep its sessions as they are
          console.error(`[ACP] Failed to validate sandboxes on gateway "${gatewayName}":`, err);
        }
      }),
    );
  }

  // Coalesces streamed changes into at most one write per interval.
  private scheduleSave(sessionId: string): void {
    if (this.saveTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.flushSave(sessionId).catch((err: unknown) => {
        console.error(`[ACP] Failed to persist session "${sessionId}":`, err);
      });
    }, SESSION_SAVE_INTERVAL_MS);
    this.saveTimers.set(sessionId, timer);
  }

  private cancelScheduledSave(sessionId: string): void {
    const timer = this.saveTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.saveTimers.delete(sessionId);
    }
  }

  // Writes the current session state right away, after any write already queued for the
  // session so that concurrent writes cannot land out of order.
  private flushSave(sessionId: string): Promise<void> {
    this.cancelScheduledSave(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      return Promise.resolve();
    }
    const previous = this.saveQueues.get(sessionId) ?? Promise.resolve();
    const write = previous.then(() => this.saveToDisk(session));
    // The returned promise reports the failure to the caller; the queue only keeps the ordering.
    this.saveQueues.set(
      sessionId,
      write.catch(() => {}),
    );
    return write;
  }

  private async saveToDisk(session: AcpSession): Promise<void> {
    const sessionId = session.info.id;
    const dir = this.directories.getAcpSessionsDirectory();
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }
    const data = {
      info: session.info,
      events: session.events,
      acpSessionId: session.acpSessionId,
      agentCommand: session.agentCommand,
      gatewayName: session.gatewayName,
    };
    await writeFile(join(dir, `${sessionId}.json`), JSON.stringify(data, undefined, 2) + '\n', 'utf-8');
  }

  private async removeFromDisk(sessionId: string): Promise<void> {
    const filePath = join(this.directories.getAcpSessionsDirectory(), `${sessionId}.json`);
    try {
      await rm(filePath);
    } catch {
      // file may not exist
    }
  }

  /** Sessions saved before the gateway was recorded can't be reconnected. */
  private getSessionGateway(session: AcpSession): string {
    if (!session.gatewayName) {
      throw new Error(
        `Session "${session.info.id}" has no gateway recorded. Start a new session on sandbox "${session.info.sandboxName}".`,
      );
    }
    return session.gatewayName;
  }

  async #listSandboxes(gatewayName: string): Promise<SandboxInfo[]> {
    const client = await this.sdkClientManager.getClient(gatewayName);
    const refs = client.sandbox.list({ workspace: OpenshellWorkspaceDefaults.WORKSPACE });
    return (await refs.all()).map(mapSdkSandboxRef);
  }
}
