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
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as acp from '@agentclientprotocol/sdk';
import { assert, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentRegistry } from '/@/plugin/agent-registry.js';
import type { Directories } from '/@/plugin/directories.js';
import type { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { OpenshellSdkFileTransfer } from '/@/plugin/openshell-cli/openshell-sdk-file-transfer.js';
import type { AcpFlowToolCallEvent, AcpSessionCreateOptions, AcpSessionInfo } from '/@api/acp-session-info.js';
import { ACP_PROMPT_TIMEOUT_SECONDS_DEFAULT } from '/@api/acp-settings.js';
import type { AgentInfo } from '/@api/agent-info.js';
import type { ApiSenderType } from '/@api/api-sender/api-sender-type.js';
import type { IConfigurationRegistry } from '/@api/configuration/models.js';
import { AGENT_LABEL, type SandboxInfo } from '/@api/openshell-gateway-info.js';

import { AcpSessionManager } from './acp-session-manager.js';

// Exposes the protected ACP callbacks so tests can drive session updates and permission
// requests directly, without reaching into private members via `as any`.
class TestAcpSessionManager extends AcpSessionManager {
  triggerSessionUpdate(sessionId: string, params: acp.SessionNotification): void {
    this.handleSessionUpdate(sessionId, params);
  }

  triggerPermissionRequest(
    sessionId: string,
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    return this.handlePermissionRequest(sessionId, params);
  }
}

vi.mock(import('node:fs'));
vi.mock(import('node:fs/promises'));
vi.mock(import('@agentclientprotocol/sdk'));
vi.mock(import('/@/plugin/openshell-cli/openshell-sdk-file-transfer.js'));

const apiSender: ApiSenderType = {
  send: vi.fn(),
  receive: vi.fn(),
};

const openshellSdkFileTransfer: OpenshellSdkFileTransfer = Object.create(OpenshellSdkFileTransfer.prototype);

const mockSandboxList = vi.fn();
const sdkSandbox = {
  execInteractive: vi.fn(),
  list: mockSandboxList,
};
const openshellSdkClientManager = {
  getClient: vi.fn().mockResolvedValue({ sandbox: sdkSandbox }),
} as unknown as OpenshellSdkClientManager;

const agentRegistry: AgentRegistry = {
  getAgent: vi.fn(),
} as unknown as AgentRegistry;

const PROMPT_TIMEOUT_SECONDS = ACP_PROMPT_TIMEOUT_SECONDS_DEFAULT;

const configurationRegistry = {
  getConfiguration: vi.fn(),
} as unknown as IConfigurationRegistry;

const FAKE_SESSIONS_DIR = join('/fake', 'acp-sessions');

const directories: Directories = {
  getAcpSessionsDirectory: vi.fn().mockReturnValue(FAKE_SESSIONS_DIR),
  getConfigurationDirectory: vi.fn(),
  getPluginsDirectory: vi.fn(),
  getPluginsScanDirectory: vi.fn(),
  getExtensionsStorageDirectory: vi.fn(),
  getContributionStorageDir: vi.fn(),
  getSafeStorageDirectory: vi.fn(),
  getDataDirectory: vi.fn(),
  getManagedDefaultsDirectory: vi.fn(),
  getSkillsDirectory: vi.fn(),
  getWorkspaceProjectsDirectory: vi.fn(),
  getSemanticRoutersDirectory: vi.fn(),
  getAgentWorkspacesConfigDirectory: vi.fn(),
} as unknown as Directories;

function createSandbox(overrides?: Partial<SandboxInfo>): SandboxInfo {
  return {
    id: 'sandbox-1',
    name: 'test-sandbox',
    phase: 'Ready',
    ...overrides,
  };
}

function createAgentInfo(overrides?: Partial<AgentInfo>): AgentInfo {
  return {
    id: 'openclaw',
    name: 'OpenClaw',
    description: 'Test agent',
    command: 'openclaw',
    acp: { args: ['acp'] },
    destinationSkillsFolder: '/skills',
    ...overrides,
  };
}

describe('AcpSessionManager', () => {
  let manager: TestAcpSessionManager;

  beforeEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
    vi.mocked(directories.getAcpSessionsDirectory).mockReturnValue(FAKE_SESSIONS_DIR);
    vi.mocked(openshellSdkClientManager.getClient).mockResolvedValue({ sandbox: sdkSandbox } as never);
    mockSandboxList.mockReturnValue({
      all: vi.fn().mockResolvedValue([]),
    });
    vi.mocked(configurationRegistry.getConfiguration).mockReturnValue({
      get: vi.fn().mockReturnValue(PROMPT_TIMEOUT_SECONDS),
    } as never);
    manager = new TestAcpSessionManager(
      apiSender,
      agentRegistry,
      directories,
      openshellSdkClientManager,
      configurationRegistry,
      openshellSdkFileTransfer,
    );
  });

  describe('resolveAgentCommand', () => {
    test('resolves agent from options.agentId', async () => {
      const agent = createAgentInfo();
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);

      const options: AcpSessionCreateOptions = {
        sandboxName: 'sb',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'openclaw',
      };
      const sandbox = createSandbox();

      const result = await manager.resolveAgentCommand(options, sandbox);

      expect(agentRegistry.getAgent).toHaveBeenCalledWith('openclaw');
      expect(result.agentInfo).toBe(agent);
      expect(result.command).toEqual(['openclaw', 'acp']);
    });

    test('resolves agent from sandbox kaiden.agent label', async () => {
      const agent = createAgentInfo({ id: 'copilot', command: 'copilot', acp: { args: ['--acp'] } });
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);

      const options: AcpSessionCreateOptions = { sandboxName: 'sb', gatewayName: 'test-gateway', prompt: 'hello' };
      const sandbox = createSandbox({ labels: { [AGENT_LABEL]: 'copilot' } });

      const result = await manager.resolveAgentCommand(options, sandbox);

      expect(agentRegistry.getAgent).toHaveBeenCalledWith('copilot');
      expect(result.command).toEqual(['copilot', '--acp']);
    });

    test('uses acp.command override when provided', async () => {
      const agent = createAgentInfo({
        id: 'claude',
        command: 'claude',
        acp: { command: 'claude-agent-acp', args: [] },
      });
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);

      const options: AcpSessionCreateOptions = {
        sandboxName: 'sb',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'claude',
      };
      const sandbox = createSandbox();

      const result = await manager.resolveAgentCommand(options, sandbox);

      expect(result.command).toEqual(['claude-agent-acp']);
    });

    test('options.agentId takes priority over sandbox label', async () => {
      const agent = createAgentInfo({ id: 'openclaw', command: 'openclaw' });
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);

      const options: AcpSessionCreateOptions = {
        sandboxName: 'sb',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'openclaw',
      };
      const sandbox = createSandbox({ labels: { [AGENT_LABEL]: 'copilot' } });

      const result = await manager.resolveAgentCommand(options, sandbox);

      expect(agentRegistry.getAgent).toHaveBeenCalledWith('openclaw');
      expect(result.agentInfo.id).toBe('openclaw');
    });

    test('throws when no agent specified and no sandbox label', async () => {
      const options: AcpSessionCreateOptions = { sandboxName: 'sb', gatewayName: 'test-gateway', prompt: 'hello' };
      const sandbox = createSandbox();

      await expect(manager.resolveAgentCommand(options, sandbox)).rejects.toThrow('No agent specified');
    });

    test('throws when agent not found in registry', async () => {
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(undefined);

      const options: AcpSessionCreateOptions = {
        sandboxName: 'sb',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'unknown',
      };
      const sandbox = createSandbox();

      await expect(manager.resolveAgentCommand(options, sandbox)).rejects.toThrow('Agent "unknown" not found');
    });

    test('throws when agent does not support ACP', async () => {
      const agent = createAgentInfo({ id: 'claude', name: 'Claude Code', acp: undefined });
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);

      const options: AcpSessionCreateOptions = {
        sandboxName: 'sb',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'claude',
      };
      const sandbox = createSandbox();

      await expect(manager.resolveAgentCommand(options, sandbox)).rejects.toThrow(
        'Agent "Claude Code" does not support ACP',
      );
    });
  });

  describe('uploadAttachments', () => {
    test('uploads image attachments to sandbox and returns remote path', async () => {
      vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockResolvedValue();

      const attachments = [{ filePath: '/local/photo.png', fileName: 'photo.png', mimeType: 'image/png' }];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).uploadAttachments('test-sandbox', attachments, 'test-gateway');

      expect(openshellSdkFileTransfer.uploadToSandbox).toHaveBeenCalledWith(
        'test-sandbox',
        '/local/photo.png',
        expect.stringContaining('/sandbox/.kaiden-attachments/'),
        'test-gateway',
      );
      expect(result).toHaveLength(1);
      expect(result[0].remotePath).toMatch(/\/sandbox\/\.kaiden-attachments\/.*\/photo\.png/);
    });

    test('uploads text attachments to sandbox instead of inlining', async () => {
      vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockResolvedValue();

      const attachments = [{ filePath: '/local/notes.txt', fileName: 'notes.txt', mimeType: 'text/plain' }];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).uploadAttachments('test-sandbox', attachments, 'test-gateway');

      expect(openshellSdkFileTransfer.uploadToSandbox).toHaveBeenCalledWith(
        'test-sandbox',
        '/local/notes.txt',
        expect.stringContaining('/sandbox/.kaiden-attachments/'),
        'test-gateway',
      );
      expect(result).toHaveLength(1);
      expect(result[0].remotePath).toMatch(/\/sandbox\/\.kaiden-attachments\/.*\/notes\.txt/);
    });

    test('uploads markdown attachments to sandbox instead of inlining', async () => {
      vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockResolvedValue();

      const attachments = [{ filePath: '/local/doc.md', fileName: 'doc.md', mimeType: 'text/markdown' }];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).uploadAttachments('test-sandbox', attachments, 'test-gateway');

      expect(openshellSdkFileTransfer.uploadToSandbox).toHaveBeenCalledWith(
        'test-sandbox',
        '/local/doc.md',
        expect.stringContaining('/sandbox/.kaiden-attachments/'),
        'test-gateway',
      );
      expect(result).toHaveLength(1);
      expect(result[0].remotePath).toMatch(/\/sandbox\/\.kaiden-attachments\/.*\/doc\.md/);
    });

    test('uploads PDF attachments to sandbox', async () => {
      vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockResolvedValue();

      const attachments = [{ filePath: '/local/doc.pdf', fileName: 'doc.pdf', mimeType: 'application/pdf' }];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).uploadAttachments('test-sandbox', attachments, 'test-gateway');

      expect(openshellSdkFileTransfer.uploadToSandbox).toHaveBeenCalled();
      expect(result[0].remotePath).toMatch(/\/sandbox\/\.kaiden-attachments\/.*\/doc\.pdf/);
    });

    test('returns undefined when no attachments', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (manager as any).uploadAttachments('test-sandbox', undefined, 'test-gateway');
      expect(result).toBeUndefined();
    });

    test('passes gateway name to uploadToSandbox when provided', async () => {
      vi.mocked(openshellSdkFileTransfer.uploadToSandbox).mockResolvedValue();

      const attachments = [{ filePath: '/local/photo.png', fileName: 'photo.png', mimeType: 'image/png' }];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (manager as any).uploadAttachments('test-sandbox', attachments, 'my-gateway');

      expect(openshellSdkFileTransfer.uploadToSandbox).toHaveBeenCalledWith(
        'test-sandbox',
        '/local/photo.png',
        expect.stringContaining('/sandbox/.kaiden-attachments/'),
        'my-gateway',
      );
    });
  });

  describe('buildContentBlocks', () => {
    test('creates resource_link for uploaded image files', () => {
      const attachments = [
        {
          filePath: '/local/photo.png',
          fileName: 'photo.png',
          mimeType: 'image/png',
          remotePath: '/sandbox/.kaiden-attachments/uuid-123/photo.png',
        },
      ];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const blocks = (manager as any).buildContentBlocks('describe this', attachments);

      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toEqual({
        type: 'resource_link',
        uri: pathToFileURL('/sandbox/.kaiden-attachments/uuid-123/photo.png').href,
        name: 'photo.png',
        mimeType: 'image/png',
      });
      expect(blocks[1]).toEqual({ type: 'text', text: 'describe this' });
    });

    test('creates resource_link for uploaded text files', () => {
      const attachments = [
        {
          filePath: '/local/notes.txt',
          fileName: 'notes.txt',
          mimeType: 'text/plain',
          remotePath: '/sandbox/.kaiden-attachments/uuid-456/notes.txt',
        },
      ];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const blocks = (manager as any).buildContentBlocks('summarize this', attachments);

      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toEqual({
        type: 'resource_link',
        uri: pathToFileURL('/sandbox/.kaiden-attachments/uuid-456/notes.txt').href,
        name: 'notes.txt',
        mimeType: 'text/plain',
      });
      expect(blocks[1]).toEqual({ type: 'text', text: 'summarize this' });
    });

    test('encodes reserved characters in resource_link URI', () => {
      const remotePath = '/sandbox/.kaiden-attachments/uuid-789/notes#final.md';
      const attachments = [
        {
          filePath: '/local/notes#final.md',
          fileName: 'notes#final.md',
          mimeType: 'text/markdown',
          remotePath,
        },
      ];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const blocks = (manager as any).buildContentBlocks('read this', attachments);

      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toEqual({
        type: 'resource_link',
        uri: pathToFileURL(remotePath).href,
        name: 'notes#final.md',
        mimeType: 'text/markdown',
      });
      // The '#' must be percent-encoded so it is not parsed as a URI fragment
      expect(blocks[0].uri).toBe(pathToFileURL(remotePath).href);
      expect(blocks[1]).toEqual({ type: 'text', text: 'read this' });
    });

    test('creates only text block when no attachments', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const blocks = (manager as any).buildContentBlocks('hello', undefined);

      expect(blocks).toEqual([{ type: 'text', text: 'hello' }]);
    });
  });

  describe('init', () => {
    test('skips loading when sessions directory does not exist', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      await manager.init();

      expect(readdir).not.toHaveBeenCalled();
    });

    test('loads sessions from disk and marks non-terminal as completed', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-1.json' as never]);

      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-1',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'running',
          createdAt: 1000,
          updatedAt: 2000,
          agentId: 'agent-1',
          agentName: 'Agent',
        },
        events: [{ kind: 'prompt', text: 'hello', timestamp: 1000 }],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.id).toBe('session-1');
      expect(sessions[0]!.status).toBe('completed');
    });

    test('preserves terminal session status on load', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-2.json' as never]);

      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-2',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'bye',
          status: 'error',
          createdAt: 1000,
          updatedAt: 2000,
          error: 'Something went wrong',
        },
        events: [],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.status).toBe('error');
      expect(sessions[0]!.error).toBe('Something went wrong');
    });

    test('skips non-json files', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['.gitkeep' as never]);

      await manager.init();

      expect(await manager.listSessions()).toHaveLength(0);
    });

    test('marks unresolved permission requests as resolved and expired on load', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-perm.json' as never]);

      const storedSession = {
        info: {
          id: 'session-perm',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'waiting_input',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [
          { kind: 'prompt', text: 'hello', timestamp: 1000 },
          {
            kind: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Run command',
            status: 'running',
            timestamp: 2000,
            permissionRequest: {
              requestId: 'req-1',
              options: [
                { name: 'Allow', kind: 'allow', optionId: 'opt-allow' },
                { name: 'Reject', kind: 'deny', optionId: 'opt-deny' },
              ],
              resolved: false,
            },
          },
        ],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const events = manager.getSessionEvents('session-perm');
      const toolCallEvent = events.find(e => e.kind === 'tool_call');
      expect(toolCallEvent).toBeDefined();
      expect(toolCallEvent!.kind).toBe('tool_call');
      if (toolCallEvent!.kind === 'tool_call') {
        expect(toolCallEvent!.permissionRequest?.resolved).toBe(true);
        expect(toolCallEvent!.permissionRequest?.expired).toBe(true);
      }

      const sessions = await manager.listSessions();
      expect(sessions[0]!.status).toBe('completed');
    });

    test('preserves already-resolved permission requests on load', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-resolved.json' as never]);

      const storedSession = {
        info: {
          id: 'session-resolved',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [
          {
            kind: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Run command',
            status: 'completed',
            timestamp: 2000,
            permissionRequest: {
              requestId: 'req-1',
              options: [
                { name: 'Allow', kind: 'allow', optionId: 'opt-allow' },
                { name: 'Reject', kind: 'deny', optionId: 'opt-deny' },
              ],
              resolved: true,
              selectedOptionId: 'opt-allow',
            },
          },
        ],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const events = manager.getSessionEvents('session-resolved');
      const toolCallEvent = events.find(e => e.kind === 'tool_call');
      expect(toolCallEvent).toBeDefined();
      if (toolCallEvent!.kind === 'tool_call') {
        expect(toolCallEvent!.permissionRequest?.resolved).toBe(true);
        expect(toolCallEvent!.permissionRequest?.expired).toBeUndefined();
        expect(toolCallEvent!.permissionRequest?.selectedOptionId).toBe('opt-allow');
      }
    });

    test('handles corrupt session files gracefully', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['bad.json' as never]);
      vi.mocked(readFile).mockResolvedValue('not valid json');

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await manager.init();

      expect(await manager.listSessions()).toHaveLength(0);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load ACP session file'),
        expect.any(SyntaxError),
      );
    });

    test('restores session events from disk', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-3.json' as never]);

      const events = [
        { kind: 'prompt', text: 'hello', timestamp: 1000 },
        { kind: 'agent_message', text: 'response', messageId: 'msg-1', turn: 0, timestamp: 2000 },
      ];
      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-3',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 3000,
        },
        events,
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const sessionEvents = manager.getSessionEvents('session-3');
      expect(sessionEvents).toHaveLength(2);
      expect(sessionEvents[0]!.kind).toBe('prompt');
      expect(sessionEvents[1]!.kind).toBe('agent_message');
    });
  });

  describe('deleteSession', () => {
    test('removes session file from disk', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-del.json' as never]);
      vi.mocked(writeFile).mockResolvedValue();
      vi.mocked(rm).mockResolvedValue();

      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-del',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();
      expect(await manager.listSessions()).toHaveLength(1);

      await manager.deleteSession('session-del');

      expect(await manager.listSessions()).toHaveLength(0);
      expect(rm).toHaveBeenCalledWith(join(FAKE_SESSIONS_DIR, 'session-del.json'));
    });
  });

  describe('renameSession', () => {
    test('updates the name field and persists to disk', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-rename.json' as never]);
      vi.mocked(writeFile).mockResolvedValue();

      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-rename',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'original prompt text',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      await manager.renameSession('session-rename', 'My Custom Name');

      const sessions = await manager.listSessions();
      expect(sessions[0]!.name).toBe('My Custom Name');
      expect(sessions[0]!.updatedAt).toBeGreaterThan(2000);
      expect(writeFile).toHaveBeenCalledWith(
        join(FAKE_SESSIONS_DIR, 'session-rename.json'),
        expect.stringContaining('"My Custom Name"'),
        'utf-8',
      );
      expect(apiSender.send).toHaveBeenCalledWith('acp-session-update');
    });

    test('persists to disk before broadcasting update event', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-order.json' as never]);

      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-order',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'prompt',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      let resolveWrite: () => void;
      const writePromise = new Promise<void>(resolve => {
        resolveWrite = resolve;
      });

      vi.mocked(writeFile).mockReturnValue(writePromise);

      await manager.init();
      const renamePromise = manager.renameSession('session-order', 'New Name');

      expect(apiSender.send).not.toHaveBeenCalledWith('acp-session-update');
      resolveWrite!();
      await renamePromise;

      expect(apiSender.send).toHaveBeenCalledWith('acp-session-update');
    });

    test('restores previous metadata when persistence fails', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-fail.json' as never]);

      const storedSession: { info: AcpSessionInfo; events: unknown[] } = {
        info: {
          id: 'session-fail',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'prompt',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));
      vi.mocked(writeFile).mockRejectedValue(new Error('disk error'));

      await manager.init();
      await expect(manager.renameSession('session-fail', 'Bad Name')).rejects.toThrow('disk error');

      const sessions = await manager.listSessions();
      expect(sessions[0]!.name).toBeUndefined();
      expect(sessions[0]!.updatedAt).toBe(2000);
      expect(apiSender.send).not.toHaveBeenCalledWith('acp-session-update');
    });

    test('throws when renaming a non-existent session', async () => {
      await manager.init();
      await expect(manager.renameSession('nonexistent', 'new name')).rejects.toThrow('Session "nonexistent" not found');
    });
  });

  describe('persistence of resume fields', () => {
    test('restores acpSessionId, agentCommand, and gatewayName from disk', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-resume.json' as never]);

      const storedSession = {
        info: {
          id: 'session-resume',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
          agentId: 'openclaw',
          agentName: 'OpenClaw',
        },
        events: [],
        acpSessionId: 'acp-123',
        agentCommand: ['openclaw', 'acp'],
        gatewayName: 'my-gateway',
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.id).toBe('session-resume');
    });

    test('restores messageTurn from max turn in persisted events', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-turn.json' as never]);

      const events = [
        { kind: 'prompt', text: 'hello', timestamp: 1000 },
        { kind: 'agent_message', text: 'first response', messageId: 'msg-1', turn: 0, timestamp: 2000 },
        { kind: 'tool_call', toolCallId: 'tc-1', title: 'tool', status: 'completed', timestamp: 3000 },
        { kind: 'agent_message', text: 'after tool', messageId: 'msg-2', turn: 1, timestamp: 4000 },
        { kind: 'prompt', text: 'follow up', timestamp: 5000 },
        { kind: 'agent_message', text: 'second response', messageId: 'msg-3', turn: 2, timestamp: 6000 },
      ];
      const storedSession = {
        info: {
          id: 'session-turn',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 6000,
        },
        events,
        acpSessionId: 'acp-456',
        agentCommand: ['agent', 'acp'],
        gatewayName: 'gw',
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const sessionEvents = manager.getSessionEvents('session-turn');
      expect(sessionEvents).toHaveLength(6);
      const agentMessages = sessionEvents.filter(e => e.kind === 'agent_message');
      expect(agentMessages).toHaveLength(3);
      const maxTurn = Math.max(...agentMessages.map(e => ('turn' in e ? (e.turn as number) : 0)));
      expect(maxTurn).toBe(2);

      // Simulate a new agent_message_chunk arriving after resume — its turn
      // must be 3 (maxTurn + 1), not collide with any persisted event.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).handleSessionUpdate('session-turn', {
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-new',
          content: { type: 'text', text: 'new response' },
        },
      });

      const updatedEvents = manager.getSessionEvents('session-turn');
      const newMessage = updatedEvents.findLast(e => e.kind === 'agent_message' && 'turn' in e && e.turn === 3);
      expect(newMessage).toBeDefined();
      expect((newMessage as { text: string }).text).toBe('new response');
    });

    test('handles missing resume fields in old persisted data', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['old-session.json' as never]);

      const storedSession = {
        info: {
          id: 'old-session',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions).toHaveLength(1);
    });
  });

  describe('sandbox validation during init', () => {
    function sessionFile(id: string, gatewayName?: string): string {
      return JSON.stringify({
        info: {
          id,
          sandboxName: 'my-sandbox',
          sandboxId: 'stale-id',
          prompt: 'hello',
          status: 'completed',
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
        gatewayName,
      });
    }

    test('marks sessions with missing sandboxes', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: 's1',
            sandboxName: 'deleted-sandbox',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'completed',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
          gatewayName: 'test-gateway',
        }),
      );
      mockSandboxList.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([
            { id: 'other-id', name: 'other-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' },
          ]),
      });

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions[0]!.sandboxId).toBeUndefined();
    });

    test('preserves sandboxId when sandbox is still ready', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: 's1',
            sandboxName: 'my-sandbox',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'completed',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
          gatewayName: 'test-gateway',
        }),
      );
      mockSandboxList.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([{ id: 'sb-id', name: 'my-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' }]),
      });

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions[0]!.sandboxId).toBe('sb-id');
    });

    test('clears sandboxId when sandbox exists but is not ready', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: 's1',
            sandboxName: 'my-sandbox',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'completed',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
          gatewayName: 'test-gateway',
        }),
      );
      mockSandboxList.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([
            { id: 'sb-id', name: 'my-sandbox', phase: 'deleting', labels: {}, resourceVersion: '1' },
          ]),
      });

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions[0]!.sandboxId).toBeUndefined();
    });

    test('validates each session against the sandboxes of its own gateway', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never, 's2.json' as never]);
      vi.mocked(readFile).mockImplementation(async path =>
        String(path).endsWith('s1.json') ? sessionFile('s1', 'gw-a') : sessionFile('s2', 'gw-b'),
      );
      vi.mocked(openshellSdkClientManager.getClient).mockImplementation(async gatewayName => {
        const id = gatewayName === 'gw-a' ? 'id-a' : 'id-b';
        const all = vi
          .fn()
          .mockResolvedValue([{ id, name: 'my-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' }]);
        return { sandbox: { list: vi.fn().mockReturnValue({ all }) } } as never;
      });

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions.find(s => s.id === 's1')?.sandboxId).toBe('id-a');
      expect(sessions.find(s => s.id === 's2')?.sandboxId).toBe('id-b');
      const gateways = vi.mocked(openshellSdkClientManager.getClient).mock.calls.map(([gateway]) => gateway);
      expect(new Set(gateways)).toEqual(new Set(['gw-a', 'gw-b']));
    });

    test('marks legacy sessions without gateway as having no sandbox', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never, 's2.json' as never]);
      vi.mocked(readFile).mockImplementation(async path =>
        String(path).endsWith('s1.json') ? sessionFile('s1') : sessionFile('s2', 'gw-a'),
      );
      vi.mocked(openshellSdkClientManager.getClient).mockImplementation(async () => {
        const all = vi
          .fn()
          .mockResolvedValue([{ id: 'id-a', name: 'my-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' }]);
        return { sandbox: { list: vi.fn().mockReturnValue({ all }) } } as never;
      });

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions.find(s => s.id === 's1')?.sandboxId).toBeUndefined();
      expect(sessions.find(s => s.id === 's2')?.sandboxId).toBe('id-a');
      // init() and listSessions() each validate once; the legacy session never reaches the SDK
      expect(vi.mocked(openshellSdkClientManager.getClient).mock.calls).toEqual([['gw-a'], ['gw-a']]);
    });

    test('still validates other gateways when one gateway fails', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never, 's2.json' as never]);
      vi.mocked(readFile).mockImplementation(async path =>
        String(path).endsWith('s1.json') ? sessionFile('s1', 'gw-a') : sessionFile('s2', 'gw-b'),
      );
      vi.mocked(openshellSdkClientManager.getClient).mockImplementation(async gatewayName => {
        if (gatewayName === 'gw-a') {
          throw new Error('gateway gw-a unreachable');
        }
        const all = vi
          .fn()
          .mockResolvedValue([{ id: 'id-b', name: 'my-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' }]);
        return { sandbox: { list: vi.fn().mockReturnValue({ all }) } } as never;
      });

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions.find(s => s.id === 's1')?.sandboxId).toBe('stale-id');
      expect(sessions.find(s => s.id === 's2')?.sandboxId).toBe('id-b');
    });

    test('handles listSandboxes failure gracefully', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: 's1',
            sandboxName: 'my-sandbox',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'completed',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
          gatewayName: 'test-gateway',
        }),
      );
      mockSandboxList.mockRejectedValue(new Error('CLI not found'));

      await manager.init();

      const sessions = await manager.listSessions();
      expect(sessions[0]!.sandboxId).toBe('sb-id');
    });
  });

  describe('sendFollowUp guard', () => {
    test('throws when sandbox is missing', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: 's1',
            sandboxName: 'gone-sandbox',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'completed',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
          gatewayName: 'test-gateway',
        }),
      );
      mockSandboxList.mockReturnValue({
        all: vi.fn().mockResolvedValue([]),
      });

      await manager.init();

      await expect(manager.sendFollowUp('s1', 'hello')).rejects.toThrow('Sandbox "gone-sandbox" no longer exists');
    });

    test('throws for a session saved without a gateway', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['s1.json' as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: 's1',
            sandboxName: 'legacy-sandbox',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'completed',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
        }),
      );

      await manager.init();

      await expect(manager.sendFollowUp('s1', 'hello')).rejects.toThrow(
        'Session "s1" has no gateway recorded. Start a new session on sandbox "legacy-sandbox".',
      );
      expect(openshellSdkClientManager.getClient).not.toHaveBeenCalled();
      const [session] = await manager.listSessions();
      assert(session);
      expect(session.status).toBe('completed');
    });
  });

  describe('setSessionModel', () => {
    test('resets contextUsed and contextSize to undefined after model switch', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(writeFile).mockResolvedValue();
      vi.mocked(readdir).mockResolvedValue(['session-model.json' as never]);

      const storedSession = {
        info: {
          id: 'session-model',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed' as const,
          createdAt: 1000,
          updatedAt: 2000,
          currentModelId: 'old-200k-model',
          contextSize: 200_000,
          contextUsed: 50_000,
        },
        events: [],
        acpSessionId: 'acp-model-test',
        agentCommand: ['openclaw', 'acp'],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      // Inject a mock connection into the session
      const mockSendRequest = vi.fn().mockResolvedValue({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sessions = (manager as any).sessions as Map<string, any>;
      const session = sessions.get('session-model');
      session.connection = { connection: { sendRequest: mockSendRequest } };

      await manager.setSessionModel('session-model', 'new-1m-model');

      const listed = await manager.listSessions();
      const updated = listed.find(s => s.id === 'session-model');

      expect(updated?.currentModelId).toBe('new-1m-model');
      expect(updated?.contextSize).toBeUndefined();
      expect(updated?.contextUsed).toBeUndefined();
      expect(mockSendRequest).toHaveBeenCalledWith('session/set_model', {
        sessionId: 'acp-model-test',
        modelId: 'new-1m-model',
      });
      expect(apiSender.send).toHaveBeenCalledWith('acp-session-update');

      await vi.waitFor(() => {
        expect(writeFile).toHaveBeenCalledWith(
          join(FAKE_SESSIONS_DIR, 'session-model.json'),
          expect.stringContaining('"new-1m-model"'),
          'utf-8',
        );
      });
    });
  });

  describe('setSessionConfigOption', () => {
    test('resets contextUsed and contextSize to undefined when config option category is model', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(writeFile).mockResolvedValue();
      vi.mocked(readdir).mockResolvedValue(['session-config.json' as never]);

      const storedSession = {
        info: {
          id: 'session-config',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed' as const,
          createdAt: 1000,
          updatedAt: 2000,
          currentModelId: 'old-model',
          contextSize: 200_000,
          contextUsed: 50_000,
          configOptions: [
            {
              id: 'model-selector',
              name: 'Model',
              category: 'model',
              type: 'select' as const,
              currentValue: 'old-model',
            },
          ],
        },
        events: [],
        acpSessionId: 'acp-config-test',
        agentCommand: ['openclaw', 'acp'],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      // Inject a mock connection with setSessionConfigOption
      const mockSetSessionConfigOption = vi.fn().mockResolvedValue({
        configOptions: [
          {
            id: 'model-selector',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'new-model',
            options: [],
          },
        ],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sessions = (manager as any).sessions as Map<string, any>;
      const session = sessions.get('session-config');
      session.connection = { setSessionConfigOption: mockSetSessionConfigOption };

      await manager.setSessionConfigOption('session-config', 'model-selector', 'new-model');

      const listed = await manager.listSessions();
      const updated = listed.find(s => s.id === 'session-config');

      expect(updated?.contextSize).toBeUndefined();
      expect(updated?.contextUsed).toBeUndefined();
      expect(apiSender.send).toHaveBeenCalledWith('acp-session-update');

      await vi.waitFor(() => {
        expect(writeFile).toHaveBeenCalledWith(
          join(FAKE_SESSIONS_DIR, 'session-config.json'),
          expect.any(String),
          'utf-8',
        );
      });
    });

    test('preserves context data when config option category is not model', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(writeFile).mockResolvedValue();
      vi.mocked(readdir).mockResolvedValue(['session-config-other.json' as never]);

      const storedSession = {
        info: {
          id: 'session-config-other',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'completed' as const,
          createdAt: 1000,
          updatedAt: 2000,
          currentModelId: 'some-model',
          contextSize: 200_000,
          contextUsed: 50_000,
          configOptions: [
            {
              id: 'theme-option',
              name: 'Theme',
              category: 'appearance',
              type: 'select' as const,
              currentValue: 'dark',
            },
          ],
        },
        events: [],
        acpSessionId: 'acp-config-other-test',
        agentCommand: ['openclaw', 'acp'],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      const mockSetSessionConfigOption = vi.fn().mockResolvedValue({
        configOptions: [
          {
            id: 'theme-option',
            name: 'Theme',
            category: 'appearance',
            type: 'select',
            currentValue: 'light',
            options: [],
          },
        ],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sessions = (manager as any).sessions as Map<string, any>;
      const session = sessions.get('session-config-other');
      session.connection = { setSessionConfigOption: mockSetSessionConfigOption };

      await manager.setSessionConfigOption('session-config-other', 'theme-option', 'light');

      const listed = await manager.listSessions();
      const updated = listed.find(s => s.id === 'session-config-other');

      expect(updated?.contextSize).toBe(200_000);
      expect(updated?.contextUsed).toBe(50_000);
    });
  });

  describe('usage_update notification', () => {
    test('notifies subscribers for cost-free usage_update events', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue(['session-usage.json' as never]);

      const storedSession = {
        info: {
          id: 'session-usage',
          sandboxName: 'sb',
          sandboxId: 'sb-id',
          prompt: 'hello',
          status: 'running' as const,
          createdAt: 1000,
          updatedAt: 2000,
        },
        events: [],
        acpSessionId: 'acp-usage-test',
        agentCommand: ['openclaw', 'acp'],
      };
      vi.mocked(readFile).mockResolvedValue(JSON.stringify(storedSession));

      await manager.init();

      vi.mocked(apiSender.send).mockClear();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any).handleSessionUpdate('session-usage', {
        update: {
          sessionUpdate: 'usage_update',
          used: 10_000,
          size: 128_000,
        },
      });

      const listed = await manager.listSessions();
      const updated = listed.find(s => s.id === 'session-usage');
      expect(updated?.contextUsed).toBe(10_000);
      expect(updated?.contextSize).toBe(128_000);
      expect(apiSender.send).toHaveBeenCalledWith('acp-session-update');
    });
  });

  describe('tool call mapping', () => {
    const SESSION_ID = 'session-tools';

    beforeEach(async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(readdir).mockResolvedValue([`${SESSION_ID}.json` as never]);
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({
          info: {
            id: SESSION_ID,
            sandboxName: 'sb',
            sandboxId: 'sb-id',
            prompt: 'hello',
            status: 'running',
            createdAt: 1000,
            updatedAt: 2000,
          },
          events: [],
        }),
      );
      await manager.init();
    });

    function sendUpdates(updates: acp.SessionUpdate[]): void {
      for (const update of updates) {
        manager.triggerSessionUpdate(SESSION_ID, { sessionId: 'acp-1', update });
      }
    }

    function getToolCall(toolCallId: string): AcpFlowToolCallEvent {
      const event = manager
        .getSessionEvents(SESSION_ID)
        .find(e => e.kind === 'tool_call' && e.toolCallId === toolCallId);
      assert(event?.kind === 'tool_call');
      return event;
    }

    test.each<{ agent: string; updates: acp.SessionUpdate[] }>([
      {
        agent: 'Claude',
        updates: [
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-cmd',
            title: '`ls -la`',
            kind: 'execute',
            status: 'pending',
            rawInput: { command: 'ls -la', description: 'List files' },
            content: [],
            _meta: { claudeCode: { toolName: 'Bash' } },
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-cmd',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'file-a\nfile-b' } }],
            _meta: { claudeCode: { toolName: 'Bash' } },
          },
        ],
      },
      {
        agent: 'Gemini',
        updates: [
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-cmd',
            title: 'ls -la',
            kind: 'execute',
            status: 'in_progress',
            locations: [],
            rawInput: { command: 'ls -la', description: 'List files' },
            content: [],
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-cmd',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'file-a\nfile-b' } }],
          },
        ],
      },
      {
        agent: 'Goose',
        updates: [
          { sessionUpdate: 'tool_call', toolCallId: 'tc-cmd', title: 'shell', status: 'pending' },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-cmd',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { command: 'ls -la', description: 'List files' },
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-cmd',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'file-a\nfile-b' } }],
          },
        ],
      },
    ])('maps an execute tool call sent by $agent to command, output and result', ({ updates }) => {
      sendUpdates(updates);

      const toolCall = getToolCall('tc-cmd');
      expect(toolCall.toolKind).toBe('execute');
      expect(toolCall.command).toBe('ls -la');
      expect(toolCall.description).toBe('List files');
      expect(toolCall.content).toBe('file-a\nfile-b');
      expect(toolCall.status).toBe('completed');
    });

    test.each<{ agent: string; updates: acp.SessionUpdate[] }>([
      {
        agent: 'Claude',
        updates: [
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-read',
            title: 'Read /src/a.ts',
            kind: 'read',
            status: 'pending',
            rawInput: { file_path: '/src/a.ts' },
            locations: [{ path: '/src/a.ts', line: 1 }],
            content: [],
            _meta: { claudeCode: { toolName: 'Read' } },
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-read',
            status: 'completed',
            _meta: { claudeCode: { toolName: 'Read' } },
          },
        ],
      },
      {
        agent: 'Gemini',
        updates: [
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-read',
            title: 'src/a.ts',
            kind: 'read',
            status: 'in_progress',
            locations: [{ path: '/src/a.ts', line: 1 }],
          },
          { sessionUpdate: 'tool_call_update', toolCallId: 'tc-read', status: 'completed' },
        ],
      },
    ])('maps a read tool call sent by $agent to the files read', ({ updates }) => {
      sendUpdates(updates);

      const toolCall = getToolCall('tc-read');
      expect(toolCall.toolKind).toBe('read');
      expect(toolCall.locations).toEqual([{ path: '/src/a.ts', line: 1 }]);
      expect(toolCall.status).toBe('completed');
    });

    test('maps a failed tool call to error status with its output', () => {
      sendUpdates([
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-fail',
          title: 'false',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'false' },
        },
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-fail',
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: 'exit code 1' } }],
        },
      ]);

      const toolCall = getToolCall('tc-fail');
      expect(toolCall.status).toBe('error');
      expect(toolCall.command).toBe('false');
      expect(toolCall.content).toBe('exit code 1');
    });

    test('drops locations line when the agent sends null', () => {
      sendUpdates([
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-loc',
          title: 'Edit',
          kind: 'edit',
          locations: [{ path: '/src/b.ts', line: null }],
        },
      ]);

      const toolCall = getToolCall('tc-loc');
      expect(toolCall.locations).toStrictEqual([{ path: '/src/b.ts', line: undefined }]);
    });

    test.each<{ label: string; update: acp.SessionUpdate; expected: string | undefined }>([
      {
        label: 'standard ACP name',
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-name', title: 't', name: 'run_shell_command' },
        expected: 'run_shell_command',
      },
      {
        label: 'Claude metadata',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-name',
          title: 't',
          _meta: { claudeCode: { toolName: 'Bash' } },
        },
        expected: 'Bash',
      },
      {
        label: 'malformed Claude metadata',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-name',
          title: 't',
          _meta: { claudeCode: { toolName: 42 } },
        },
        expected: undefined,
      },
    ])('reads the tool name from $label', ({ update, expected }) => {
      sendUpdates([update]);

      expect(getToolCall('tc-name').toolName).toBe(expected);
    });

    test('ignores non-string command and description in rawInput', () => {
      sendUpdates([
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-raw',
          title: 'Run',
          kind: 'execute',
          rawInput: { command: ['ls', '-la'], description: 42 },
        },
      ]);

      const toolCall = getToolCall('tc-raw');
      expect(toolCall.command).toBeUndefined();
      expect(toolCall.description).toBeUndefined();
    });

    test('ignores non-text tool call content', () => {
      sendUpdates([
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-diff',
          title: 'Edit',
          kind: 'edit',
          content: [
            { type: 'diff', path: '/src/b.ts', oldText: 'a', newText: 'b' },
            { type: 'content', content: { type: 'text', text: 'edited' } },
          ],
        },
      ]);

      expect(getToolCall('tc-diff').content).toBe('edited');
    });
  });

  interface MockExecSession {
    pushStderr: (data: string) => void;
    end: (exitCode: number) => void;
  }

  async function setupSdkSession(opts?: { promptError?: Error }): Promise<{
    sessionId: string;
    mockExec: MockExecSession;
  }> {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(writeFile).mockResolvedValue();

    const agent = createAgentInfo();
    vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);
    mockSandboxList.mockReturnValue({
      all: vi
        .fn()
        .mockResolvedValue([
          { id: 'sandbox-1', name: 'test-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' },
        ]),
    });

    type ExecStreamEvent = { stream: 'stdout' | 'stderr'; data: Buffer } | { type: 'exit'; exitCode: number };
    const events: ExecStreamEvent[] = [];
    let eventResolve: ((result: IteratorResult<ExecStreamEvent>) => void) | undefined;
    let iterDone = false;
    let doneResolve!: (code: number) => void;
    const donePromise = new Promise<number>(r => {
      doneResolve = r;
    });

    const output: AsyncIterable<ExecStreamEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<ExecStreamEvent>> {
            if (events.length > 0) {
              return Promise.resolve({ value: events.shift()!, done: false });
            }
            if (iterDone) {
              return Promise.resolve({ value: undefined as never, done: true });
            }
            return new Promise(r => {
              eventResolve = r;
            });
          },
        };
      },
    };

    const mockSession = {
      output,
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
      done: donePromise,
    };

    sdkSandbox.execInteractive.mockResolvedValue(mockSession);

    const mockConnection = {
      initialize: vi.fn().mockResolvedValue({ protocolVersion: '0.1' }),
      newSession: vi.fn().mockResolvedValue({ sessionId: 'acp-1' }),
      prompt: opts?.promptError
        ? vi.fn().mockRejectedValue(opts.promptError)
        : vi.fn().mockReturnValue(new Promise(() => {})),
      cancel: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(acp.ClientSideConnection).mockImplementation(function () {
      return mockConnection as never;
    });
    vi.mocked(acp.ndJsonStream).mockReturnValue({} as never);

    const options: AcpSessionCreateOptions = {
      sandboxName: 'test-sandbox',
      gatewayName: 'test-gateway',
      prompt: 'hello',
      agentId: 'openclaw',
    };

    const session = await manager.createSession(options);

    await vi.waitFor(() => {
      expect(mockConnection.prompt).toHaveBeenCalled();
    });

    function pushEvent(event: ExecStreamEvent): void {
      if (eventResolve) {
        const r = eventResolve;
        eventResolve = undefined;
        r({ value: event, done: false });
      } else {
        events.push(event);
      }
    }

    return {
      sessionId: session.id,
      mockExec: {
        pushStderr: (data: string): void => {
          pushEvent({ stream: 'stderr', data: Buffer.from(data) });
        },
        end: (exitCode: number): void => {
          iterDone = true;
          if (eventResolve) {
            const r = eventResolve;
            eventResolve = undefined;
            r({ value: undefined as never, done: true });
          }
          // Defer done resolution to let the output loop drain queued events first
          queueMicrotask(() => queueMicrotask(() => doneResolve(exitCode)));
        },
      },
    };
  }

  describe('createSession', () => {
    function setupConnectionMocks(): {
      initialize: ReturnType<typeof vi.fn>;
      newSession: ReturnType<typeof vi.fn>;
      prompt: ReturnType<typeof vi.fn>;
    } {
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(createAgentInfo());
      mockSandboxList.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([
            { id: 'sandbox-1', name: 'test-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' },
          ]),
      });

      const mockSession = {
        output: {
          [Symbol.asyncIterator]: (): AsyncIterator<unknown> => ({
            next: (): Promise<IteratorResult<unknown>> => Promise.resolve({ value: undefined, done: true }),
          }),
        },
        write: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
        done: new Promise<number>(() => {}),
      };
      sdkSandbox.execInteractive.mockResolvedValue(mockSession);

      const mockConnection = {
        initialize: vi.fn().mockResolvedValue({ protocolVersion: '0.1' }),
        newSession: vi.fn().mockResolvedValue({ sessionId: 'acp-1' }),
        prompt: vi.fn().mockReturnValue(new Promise(() => {})),
      };
      vi.mocked(acp.ClientSideConnection).mockImplementation(function () {
        return mockConnection as never;
      });
      vi.mocked(acp.ndJsonStream).mockReturnValue({} as never);
      return mockConnection;
    }

    test('looks up the sandbox and runs the agent on the requested gateway', async () => {
      setupConnectionMocks();
      const remoteSandbox = {
        list: vi.fn().mockReturnValue({
          all: vi
            .fn()
            .mockResolvedValue([
              { id: 'sandbox-1', name: 'test-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' },
            ]),
        }),
        execInteractive: vi.fn(sdkSandbox.execInteractive.getMockImplementation()),
      };
      vi.mocked(openshellSdkClientManager.getClient).mockImplementation(async gatewayName =>
        gatewayName === 'remote' ? ({ sandbox: remoteSandbox } as never) : ({ sandbox: sdkSandbox } as never),
      );

      await manager.createSession({ sandboxName: 'test-sandbox', gatewayName: 'remote', agentId: 'openclaw' });

      expect(remoteSandbox.list).toHaveBeenCalled();
      expect(remoteSandbox.execInteractive).toHaveBeenCalledWith(
        'test-sandbox',
        expect.arrayContaining(['openclaw']),
        expect.anything(),
      );
      expect(sdkSandbox.list).not.toHaveBeenCalled();
      expect(sdkSandbox.execInteractive).not.toHaveBeenCalled();
    });

    test('names a prompt-less session after its sandbox', async () => {
      setupConnectionMocks();

      const session = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        agentId: 'openclaw',
      });

      expect(session.name).toBe('test-sandbox');
      expect(session.prompt).toBe('');
    });

    test('appends a numeric suffix for further prompt-less sessions on the same sandbox', async () => {
      setupConnectionMocks();

      const first = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        agentId: 'openclaw',
      });
      const second = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        agentId: 'openclaw',
      });
      const third = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        agentId: 'openclaw',
      });

      expect(first.name).toBe('test-sandbox');
      expect(second.name).toBe('test-sandbox (2)');
      expect(third.name).toBe('test-sandbox (3)');
    });

    test('keeps the prompt as title and leaves name unset when a prompt is provided', async () => {
      setupConnectionMocks();

      const session = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'openclaw',
      });

      expect(session.name).toBeUndefined();
      expect(session.prompt).toBe('hello');
    });

    test('omits the prompt flow event when created without a prompt', async () => {
      setupConnectionMocks();

      const session = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        agentId: 'openclaw',
      });

      expect(manager.getSessionEvents(session.id)).toHaveLength(0);
    });

    test('fetches capabilities then leaves the session idle without sending a prompt', async () => {
      const connection = setupConnectionMocks();

      const session = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        agentId: 'openclaw',
      });

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        expect(sessions.find(s => s.id === session.id)?.status).toBe('idle');
      });
      expect(connection.initialize).toHaveBeenCalled();
      expect(connection.newSession).toHaveBeenCalled();
      expect(connection.prompt).not.toHaveBeenCalled();
    });
  });

  describe('prompt timeout', () => {
    const neverResolve = (): Promise<never> => new Promise<never>(() => {});
    const TIMEOUT_MS = PROMPT_TIMEOUT_SECONDS * 1_000;

    beforeEach(() => {
      vi.useFakeTimers();
    });

    async function setupSessionWithConnection(opts?: {
      promptResult?: { stopReason: string };
    }): Promise<{ sessionId: string }> {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(writeFile).mockResolvedValue();

      const agent = createAgentInfo();
      vi.mocked(agentRegistry.getAgent).mockResolvedValue(agent);
      mockSandboxList.mockReturnValue({
        all: vi
          .fn()
          .mockResolvedValue([
            { id: 'sandbox-1', name: 'test-sandbox', phase: 'ready', labels: {}, resourceVersion: '1' },
          ]),
      });

      const mockSession = {
        output: {
          [Symbol.asyncIterator](): AsyncIterator<never> {
            return { next: neverResolve };
          },
        },
        write: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
        done: neverResolve(),
      };
      sdkSandbox.execInteractive.mockResolvedValue(mockSession);

      vi.mocked(acp.ClientSideConnection.prototype.initialize).mockResolvedValue({ protocolVersion: '0.1' } as never);
      vi.mocked(acp.ClientSideConnection.prototype.newSession).mockResolvedValue({ sessionId: 'acp-1' } as never);
      vi.mocked(acp.ClientSideConnection.prototype.cancel).mockResolvedValue(undefined as never);

      if (opts?.promptResult) {
        vi.mocked(acp.ClientSideConnection.prototype.prompt).mockResolvedValue(opts.promptResult as never);
      } else {
        vi.mocked(acp.ClientSideConnection.prototype.prompt).mockReturnValue(neverResolve() as never);
      }

      vi.mocked(acp.ndJsonStream).mockReturnValue({} as never);

      const session = await manager.createSession({
        sandboxName: 'test-sandbox',
        gatewayName: 'test-gateway',
        prompt: 'hello',
        agentId: 'openclaw',
      });

      await vi.waitFor(() => {
        expect(acp.ClientSideConnection.prototype.prompt).toHaveBeenCalled();
      });

      return { sessionId: session.id };
    }

    test('transitions to error status when prompt does not respond within timeout', async () => {
      const { sessionId } = await setupSessionWithConnection();

      vi.advanceTimersByTime(TIMEOUT_MS);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const session = sessions.find(s => s.id === sessionId);
        assert(session);
        expect(session.status).toBe('error');
        assert(session.error);
        expect(session.error).toContain('timed out');
        expect(session.error).toContain(String(PROMPT_TIMEOUT_SECONDS));
      });

      expect(acp.ClientSideConnection.prototype.cancel).toHaveBeenCalledWith({ sessionId: 'acp-1' });
    });

    test('completes successfully when prompt responds before timeout', async () => {
      const { sessionId } = await setupSessionWithConnection({ promptResult: { stopReason: 'end_turn' } });

      // Let the startAcpSession complete
      await vi.advanceTimersByTimeAsync(0);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const updated = sessions.find(s => s.id === sessionId);
        assert(updated);
        expect(updated.status).toBe('completed');
      });

      // Advance past the deadline to prove the timer was cleared
      vi.advanceTimersByTime(TIMEOUT_MS * 2);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const updated = sessions.find(s => s.id === sessionId);
        assert(updated);
        expect(updated.status).toBe('completed');
      });

      expect(acp.ClientSideConnection.prototype.cancel).not.toHaveBeenCalled();
    });

    test('handles cancel failure gracefully on timeout', async () => {
      const { sessionId } = await setupSessionWithConnection();

      vi.mocked(acp.ClientSideConnection.prototype.cancel).mockRejectedValue(new Error('cancel failed'));

      vi.advanceTimersByTime(TIMEOUT_MS);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const session = sessions.find(s => s.id === sessionId);
        assert(session);
        expect(session.status).toBe('error');
        assert(session.error);
        expect(session.error).toContain('timed out');
      });
    });

    test('timeout message wins over stderr when stderr is present', async () => {
      const { sessionId, mockExec } = await setupSdkSession();

      // The agent emits stderr noise but never answers the prompt, so the inactivity timer fires.
      mockExec.pushStderr('some noisy stderr output');
      // Let the output loop record the stderr line before the timeout fires.
      await vi.advanceTimersByTimeAsync(0);

      vi.advanceTimersByTime(TIMEOUT_MS);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const updated = sessions.find(s => s.id === sessionId);
        assert(updated);
        expect(updated.status).toBe('error');
        assert(updated.error);
        expect(updated.error).toContain('timed out');
        expect(updated.error).not.toContain('noisy stderr');
      });
    });

    test('does not time out when agent streams session updates within deadline', async () => {
      const { sessionId } = await setupSessionWithConnection();

      // Advance to just before the timeout, then send a session update to reset the timer
      vi.advanceTimersByTime(TIMEOUT_MS - 1_000);

      manager.triggerSessionUpdate(sessionId, {
        sessionId: 'acp-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-1',
          content: { type: 'text', text: 'still working...' },
        },
      });

      // Advance again just before the new timeout - should still be running
      vi.advanceTimersByTime(TIMEOUT_MS - 1_000);

      const sessions = await manager.listSessions();
      const session = sessions.find(s => s.id === sessionId);
      assert(session);
      expect(session.status).toBe('running');

      // Now let the full timeout elapse without activity
      vi.advanceTimersByTime(TIMEOUT_MS);

      await vi.waitFor(async () => {
        const updated = (await manager.listSessions()).find(s => s.id === sessionId);
        assert(updated);
        expect(updated.status).toBe('error');
        assert(updated.error);
        expect(updated.error).toContain('timed out');
      });
    });

    test('does not time out during a permission wait', async () => {
      const { sessionId } = await setupSessionWithConnection();

      // Simulate a permission request which should pause the timer
      const permissionPromise = manager.triggerPermissionRequest(sessionId, {
        sessionId: 'acp-1',
        toolCall: { toolCallId: 'tc-1', title: 'Run command' },
        options: [
          { name: 'Allow', kind: 'allow_once', optionId: 'opt-allow' },
          { name: 'Deny', kind: 'reject_once', optionId: 'opt-deny' },
        ],
      });

      // Advance well past the timeout - should NOT trigger because timer is paused
      vi.advanceTimersByTime(TIMEOUT_MS * 3);

      const sessions = await manager.listSessions();
      const session = sessions.find(s => s.id === sessionId);
      assert(session);
      expect(session.status).toBe('waiting_input');
      expect(session.error).toBeUndefined();

      // Get the requestId from the session events
      const events = manager.getSessionEvents(sessionId);
      const toolCallEvent = events.find(e => e.kind === 'tool_call' && 'permissionRequest' in e && e.permissionRequest);
      assert(toolCallEvent);
      assert(toolCallEvent.kind === 'tool_call');
      const requestId = toolCallEvent.permissionRequest?.requestId;
      assert(requestId);

      // Resolve the permission request
      manager.respondToRequest({
        sessionId,
        requestId,
        type: 'permission',
        data: { optionId: 'opt-allow' },
      });

      await permissionPromise;

      // After permission resolves, timer should restart - advance past it
      vi.advanceTimersByTime(TIMEOUT_MS);

      await vi.waitFor(async () => {
        const updated = (await manager.listSessions()).find(s => s.id === sessionId);
        assert(updated);
        expect(updated.status).toBe('error');
        assert(updated.error);
        expect(updated.error).toContain('timed out');
      });
    });

    test('sendFollowUp transitions to error on timeout', async () => {
      const { sessionId } = await setupSessionWithConnection({ promptResult: { stopReason: 'end_turn' } });
      await vi.advanceTimersByTimeAsync(0);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const session = sessions.find(s => s.id === sessionId);
        assert(session);
        expect(session.status).toBe('completed');
      });

      vi.mocked(acp.ClientSideConnection.prototype.prompt).mockReturnValue(neverResolve() as never);

      const followUpPromise = manager.sendFollowUp(sessionId, 'follow up question');
      await vi.advanceTimersByTimeAsync(0);

      vi.advanceTimersByTime(TIMEOUT_MS);

      await expect(followUpPromise).rejects.toThrow('timed out');

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const session = sessions.find(s => s.id === sessionId);
        assert(session);
        expect(session.status).toBe('error');
        assert(session.error);
        expect(session.error).toContain('timed out');
        expect(session.error).toContain(String(PROMPT_TIMEOUT_SECONDS));
      });

      expect(acp.ClientSideConnection.prototype.cancel).toHaveBeenCalledWith({ sessionId: 'acp-1' });
    });

    test('reconnect-retry path transitions to error on timeout after reconnection', async () => {
      const { sessionId } = await setupSessionWithConnection({ promptResult: { stopReason: 'end_turn' } });
      await vi.advanceTimersByTimeAsync(0);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const session = sessions.find(s => s.id === sessionId);
        assert(session);
        expect(session.status).toBe('completed');
      });

      vi.mocked(acp.ClientSideConnection.prototype.prompt)
        .mockRejectedValueOnce(new Error('connection closed'))
        .mockReturnValue(neverResolve() as never);

      const followUpPromise = manager.sendFollowUp(sessionId, 'follow up question');
      await vi.advanceTimersByTimeAsync(0);

      vi.advanceTimersByTime(TIMEOUT_MS);

      await expect(followUpPromise).rejects.toThrow('timed out');

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const session = sessions.find(s => s.id === sessionId);
        assert(session);
        expect(session.status).toBe('error');
        assert(session.error);
        expect(session.error).toContain('timed out');
      });
    });

    test('does not time out when the configured timeout is 0 (disabled)', async () => {
      vi.mocked(configurationRegistry.getConfiguration).mockReturnValue({
        get: vi.fn().mockReturnValue(0),
      } as never);

      const { sessionId } = await setupSessionWithConnection();

      // Advance well past what the default deadline would be: the prompt hangs but the
      // session must stay running because the timeout is disabled.
      vi.advanceTimersByTime(TIMEOUT_MS * 3);
      await vi.advanceTimersByTimeAsync(0);

      const sessions = await manager.listSessions();
      const session = sessions.find(s => s.id === sessionId);
      assert(session);
      expect(session.status).toBe('running');
      expect(session.error).toBeUndefined();
      expect(acp.ClientSideConnection.prototype.cancel).not.toHaveBeenCalled();
    });

    test('cancelSession during an active prompt timer ends as cancelled, not error', async () => {
      const { sessionId } = await setupSessionWithConnection();

      manager.cancelSession(sessionId);

      // The inactivity timer must have been cleared on cancel: advancing past the deadline
      // must not flip the status from 'cancelled' to 'error'.
      vi.advanceTimersByTime(TIMEOUT_MS * 2);
      await vi.advanceTimersByTimeAsync(0);

      const sessions = await manager.listSessions();
      const session = sessions.find(s => s.id === sessionId);
      assert(session);
      expect(session.status).toBe('cancelled');
      expect(session.error).toBeUndefined();
    });
  });

  // A session that already failed (e.g. a follow-up error) must keep its error when the
  // agent process later exits: the done/stream-error handlers skip sessions already in 'error'.
  describe('process exit after error status', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    test('does not flip an errored session to completed when the process later exits 0', async () => {
      const { sessionId, mockExec } = await setupSdkSession({ promptError: new Error('original prompt failure') });

      await vi.waitFor(async () => {
        const s = (await manager.listSessions()).find(x => x.id === sessionId);
        assert(s);
        expect(s.status).toBe('error');
        expect(s.error).toContain('original prompt failure');
      });

      mockExec.end(0);
      await vi.advanceTimersByTimeAsync(0);

      const after = (await manager.listSessions()).find(x => x.id === sessionId);
      assert(after);
      expect(after.status).toBe('error');
      expect(after.error).toContain('original prompt failure');
    });

    test('does not overwrite an errored session message with stderr when the process later exits non-zero', async () => {
      const { sessionId, mockExec } = await setupSdkSession({ promptError: new Error('original prompt failure') });

      await vi.waitFor(async () => {
        const s = (await manager.listSessions()).find(x => x.id === sessionId);
        assert(s);
        expect(s.status).toBe('error');
      });

      mockExec.pushStderr('late noisy stderr');
      await vi.advanceTimersByTimeAsync(0);
      mockExec.end(1);
      await vi.advanceTimersByTimeAsync(0);

      const after = (await manager.listSessions()).find(x => x.id === sessionId);
      assert(after);
      expect(after.status).toBe('error');
      assert(after.error);
      expect(after.error).toContain('original prompt failure');
      expect(after.error).not.toContain('noisy stderr');
    });
  });

  describe('ANSI code stripping in error messages', () => {
    test('strips ANSI escape codes from stderr lines on process exit', async () => {
      const { mockExec, sessionId } = await setupSdkSession();

      mockExec.pushStderr('\x1b[31m×\x1b[0m code: service unavailable');
      mockExec.pushStderr('\x1b[1m\x1b[33mwarning:\x1b[0m connection lost');
      mockExec.end(1);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const updatedSession = sessions.find(s => s.id === sessionId);
        expect(updatedSession?.error).toBeDefined();
        expect(updatedSession!.error).not.toContain('\x1b[');
        expect(updatedSession!.error).toContain('code: service unavailable');
        expect(updatedSession!.error).toContain('warning:');
        expect(updatedSession!.error).toContain('connection lost');
      });
    });

    test('handles stderr lines without ANSI codes unchanged', async () => {
      const { mockExec, sessionId } = await setupSdkSession();

      mockExec.pushStderr('plain error message');
      mockExec.end(1);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const updatedSession = sessions.find(s => s.id === sessionId);
        expect(updatedSession?.error).toBe('plain error message');
      });
    });

    test('handles empty stderr lines after stripping ANSI codes', async () => {
      const { mockExec, sessionId } = await setupSdkSession();

      mockExec.pushStderr('\x1b[31m×\x1b[0m supervisor relay failed');
      mockExec.end(1);

      await vi.waitFor(async () => {
        const sessions = await manager.listSessions();
        const updatedSession = sessions.find(s => s.id === sessionId);
        expect(updatedSession?.error).toBe('× supervisor relay failed');
      });
    });
  });
});
