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

import { type Writable, writable } from 'svelte/store';

import { isAcpFlowEventUpdate } from '/@/kaiden/lib/acp-sessions/acp-flow-events';
import { EventStore } from '/@/stores/event-store';
import type { AcpFlowEventUpdate, AcpSessionInfo } from '/@api/acp-session-info';
import type { IDisposable } from '/@api/disposable';

export const acpSessions: Writable<AcpSessionInfo[]> = writable([]);

let readyToUpdate = false;

export async function checkForUpdate(eventName: string): Promise<boolean> {
  if ('extensions-already-started' === eventName) {
    readyToUpdate = true;
  }
  return readyToUpdate;
}

const listSessions = async (): Promise<AcpSessionInfo[]> => {
  return window.listAcpSessions();
};

export const acpSessionsEventStore = new EventStore<AcpSessionInfo[]>(
  'acp-sessions',
  acpSessions,
  checkForUpdate,
  ['acp-session-update'],
  ['extensions-already-started'],
  listSessions,
);
export const acpSessionsEventStoreInfo = acpSessionsEventStore.setup();

/**
 * Subscribes to incremental changes of session flow events (one changed or appended event per
 * notification), so views do not have to fetch the full history on every streamed chunk.
 */
export function onAcpFlowEventUpdate(listener: (update: AcpFlowEventUpdate) => void): IDisposable | undefined {
  return window.events?.receive('acp-session-event', (data: unknown) => {
    if (isAcpFlowEventUpdate(data)) {
      listener(data);
    } else {
      console.error('Ignoring malformed ACP session event update', data);
    }
  });
}
