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

import type { AcpFlowEvent, AcpFlowEventUpdate } from '/@api/acp-session-info';

export function isAcpFlowEventUpdate(data: unknown): data is AcpFlowEventUpdate {
  return (
    typeof data === 'object' &&
    !!data &&
    'sessionId' in data &&
    typeof data.sessionId === 'string' &&
    'index' in data &&
    typeof data.index === 'number' &&
    Number.isInteger(data.index) &&
    data.index >= 0 &&
    'event' in data &&
    typeof data.event === 'object' &&
    !!data.event
  );
}

/**
 * Applies an incremental update in place: replaces the event at `update.index`, or appends it
 * when the index is the end of the list. Only the changed entry is touched, so the UI does not
 * re-render the whole history.
 *
 * @returns false when the update does not follow the known events (a gap), meaning the full
 * event list must be fetched again.
 */
export function applyAcpFlowEventUpdate(events: AcpFlowEvent[], update: AcpFlowEventUpdate): boolean {
  if (update.index < events.length) {
    events[update.index] = update.event;
    return true;
  }
  if (update.index === events.length) {
    events.push(update.event);
    return true;
  }
  return false;
}
