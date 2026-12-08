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

import type { OpenShellClient } from '@nvidia/openshell-sdk';
import { inject, injectable } from 'inversify';
import type { WebSocket } from 'ws';

import { AgentWorkspaceManager } from '/@/plugin/agent-workspace/agent-workspace-manager.js';
import { OpenshellSdkClientManager } from '/@/plugin/openshell-cli/openshell-sdk-client-manager.js';
import { InteractiveShellCommand } from '/@/plugin/util/shell-command.js';

interface ControlMessage {
  type?: unknown;
  cols?: unknown;
  rows?: unknown;
  command?: unknown;
}

interface TerminalSession {
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
}

/**
 * Serves the terminal protocol of the local API server on an upgraded WebSocket: an interactive shell in a sandbox,
 * or the agent session shared with the UI.
 */
@injectable()
export class ApiTerminalHandler {
  // terminal input is small: bounds the input queued while a session starts
  protected static readonly MAX_PENDING_BYTES = 1024 * 1024;
  // agent output cannot be paused for one client: a client this far behind is dropped (the snapshot sent on attach fits)
  protected static readonly MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
  protected static readonly DEFAULT_COLS = 80;
  protected static readonly DEFAULT_ROWS = 24;

  constructor(
    @inject(OpenshellSdkClientManager) private sdkClientManager: OpenshellSdkClientManager,
    @inject(AgentWorkspaceManager) private agentWorkspaceManager: AgentWorkspaceManager,
    @inject(InteractiveShellCommand) private interactiveShellCommand: readonly string[],
  ) {}

  #isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string');
  }

  #dimension(value: unknown, fallback: number): number {
    return Number.isInteger(value) && Number(value) > 0 && Number(value) <= 1000 ? Number(value) : fallback;
  }

  #parseControl(data: Buffer): ControlMessage {
    try {
      const parsed: unknown = JSON.parse(data.toString());
      return typeof parsed === 'object' && parsed !== null ? parsed : {};
    } catch (err: unknown) {
      console.debug('API server: ignoring malformed control message', err);
      return {};
    }
  }

  // where names the sandbox and gateway in the logs; the client already knows them and only gets the context
  #sendError(ws: WebSocket, context: string, where: string, err: unknown): void {
    console.error(`API server: ${context} on ${where} failed`, err);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', error: `Failed: ${context}` }));
      ws.close();
    }
  }

  // the first text frame starts the session; frames received while it is being set up are queued, not dropped
  #serveTerminal(
    ws: WebSocket,
    context: string,
    where: string,
    open: (start: ControlMessage) => Promise<TerminalSession | undefined>,
  ): void {
    let session: TerminalSession | undefined;
    let starting = false;
    const pending: [Buffer, boolean][] = [];
    let pendingBytes = 0;
    // ws calls message listeners synchronously: a session whose input closed (remote exit) must not throw out of them
    const handle = (target: TerminalSession, data: Buffer, isBinary: boolean): void => {
      try {
        if (isBinary) {
          target.write(data);
          return;
        }
        const msg = this.#parseControl(data);
        if (msg.type === 'resize') {
          target.resize(
            this.#dimension(msg.cols, ApiTerminalHandler.DEFAULT_COLS),
            this.#dimension(msg.rows, ApiTerminalHandler.DEFAULT_ROWS),
          );
        }
      } catch (err: unknown) {
        this.#sendError(ws, context, where, err);
      }
    };
    const start = async (data: Buffer): Promise<void> => {
      try {
        const opened = await open(this.#parseControl(data));
        session = opened;
        const queued = pending.splice(0);
        if (opened) {
          for (const [data, isBinary] of queued) handle(opened, data, isBinary);
        }
      } catch (err: unknown) {
        pending.length = 0;
        this.#sendError(ws, context, where, err);
      }
    };
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (session) {
        handle(session, data, isBinary);
      } else if (starting) {
        pendingBytes += data.length;
        if (pendingBytes > ApiTerminalHandler.MAX_PENDING_BYTES) {
          pending.length = 0;
          ws.close(1009, 'Too much input before the session started');
          return;
        }
        pending.push([data, isBinary]);
      } else {
        starting = true;
        start(data).catch((err: unknown) => console.error(`API server: failed to start ${context} on ${where}`, err));
      }
    });
  }

  // an interactive shell in the sandbox, or the command sent in the first frame
  servePty(ws: WebSocket, sandboxName: string, gateway: string): void {
    const abortController = new AbortController();
    ws.on('close', () => abortController.abort());
    const where = `"${sandboxName}" (gateway ${gateway})`;
    this.#serveTerminal(ws, 'terminal session', where, async start => {
      const command =
        this.#isStringArray(start.command) && start.command.length ? start.command : [...this.interactiveShellCommand];
      let execSession: Awaited<ReturnType<OpenShellClient['sandbox']['execInteractive']>>;
      try {
        const client = await this.sdkClientManager.getClient(gateway);
        execSession = await client.sandbox.execInteractive(sandboxName, command, {
          tty: true,
          cols: this.#dimension(start.cols, ApiTerminalHandler.DEFAULT_COLS),
          rows: this.#dimension(start.rows, ApiTerminalHandler.DEFAULT_ROWS),
          signal: abortController.signal,
        });
      } catch (err: unknown) {
        // the client left while the session was opening: a normal end, not a failure
        if (abortController.signal.aborted) {
          console.debug(
            `API server: client left while opening terminal session on "${sandboxName}" (gateway ${gateway})`,
            err,
          );
          return undefined;
        }
        throw err;
      }
      if (abortController.signal.aborted) {
        execSession.close();
        return undefined;
      }
      ws.on('close', () => execSession.close());

      (async (): Promise<void> => {
        for await (const event of execSession.output) {
          if (ws.readyState !== ws.OPEN) break;
          if ('type' in event) {
            ws.send(JSON.stringify({ type: 'exit', exitCode: event.exitCode }));
            break;
          }
          // waiting for each frame to be written stops reading output a slow client cannot keep up with
          await new Promise<void>((resolve, reject) => ws.send(event.data, err => (err ? reject(err) : resolve())));
        }
        if (ws.readyState === ws.OPEN) {
          ws.close();
        }
      })().catch((err: unknown) => {
        // the stream or a send throws once the client disconnects: that is a normal end
        if (!abortController.signal.aborted && ws.readyState === ws.OPEN) {
          this.#sendError(ws, 'terminal session', where, err);
        } else {
          console.debug(`API server: terminal session output on ${where} ended after the client left`, err);
        }
      });

      return {
        write: (data): void => execSession.write(Buffer.from(data)),
        resize: (cols, rows): void => execSession.resize(cols, rows),
      };
    });
  }

  // attaches to the agent session shared with the UI: closing the socket detaches without stopping the agent
  serveAgent(ws: WebSocket, sandboxName: string, gateway: string): void {
    let detach: (() => void) | undefined;
    let closed = false;
    ws.on('close', () => {
      closed = true;
      detach?.();
    });

    // onError carries the agent's stderr stream, not a failure: the terminal shows it like stdout
    const forward = (content: string): void => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > ApiTerminalHandler.MAX_BUFFERED_BYTES) {
        console.warn(
          `API server: dropping a client too slow for the agent session on "${sandboxName}" (gateway ${gateway})`,
        );
        // the close handler detaches: the agent keeps running for the other clients
        ws.terminate();
        return;
      }
      ws.send(Buffer.from(content));
    };
    this.#serveTerminal(ws, 'agent session', `"${sandboxName}" (gateway ${gateway})`, async start => {
      let terminal: Awaited<ReturnType<AgentWorkspaceManager['attachAgentTerminal']>>;
      try {
        terminal = await this.agentWorkspaceManager.attachAgentTerminal(sandboxName, gateway, {
          onData: forward,
          onError: forward,
          onEnd: () => {
            if (ws.readyState === ws.OPEN) {
              // the shared session does not report an exit status
              ws.send(JSON.stringify({ type: 'exit' }));
              ws.close();
            }
          },
        });
      } catch (err: unknown) {
        // the client left while attaching: a normal end, not a failure
        if (closed) {
          console.debug(
            `API server: client left while opening agent session on "${sandboxName}" (gateway ${gateway})`,
            err,
          );
          return undefined;
        }
        throw err;
      }
      detach = terminal.detach;
      if (closed) {
        detach();
        return undefined;
      }
      if (start.cols !== undefined && start.rows !== undefined) {
        terminal.resize(
          this.#dimension(start.cols, ApiTerminalHandler.DEFAULT_COLS),
          this.#dimension(start.rows, ApiTerminalHandler.DEFAULT_ROWS),
        );
      }
      // streaming decoder keeps multibyte characters split across frames intact
      const decoder = new TextDecoder();
      return {
        write: (data): void => terminal.write(decoder.decode(data, { stream: true })),
        resize: (cols, rows): void => terminal.resize(cols, rows),
      };
    });
  }
}
