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

import type { AcpFlowEvent, AcpFlowToolCallEvent } from '/@api/acp-session-info';

export const GENERIC_ACTIVITY_LABEL = 'Working';
export const THINKING_ACTIVITY_LABEL = 'Thinking';
export const RESPONDING_ACTIVITY_LABEL = 'Writing response';

export interface AcpSessionActivity {
  /** Human-readable description of what the agent is currently doing. */
  label: string;
  /** Timestamp (ms) at which the current activity started, when a structured activity is known. */
  activityStartedAt?: number;
  /** Timestamp (ms) at which the current turn started (latest prompt), when known. */
  turnStartedAt?: number;
}

type ActivityEvent = Extract<AcpFlowEvent, { kind: 'tool_call' | 'thinking' | 'agent_message' }>;

function isActivityEvent(event: AcpFlowEvent): event is ActivityEvent {
  return event.kind === 'tool_call' || event.kind === 'thinking' || event.kind === 'agent_message';
}

function isRunningToolCall(event: AcpFlowEvent): event is AcpFlowToolCallEvent {
  return event.kind === 'tool_call' && event.status === 'running';
}

function toolCallActivity(event: AcpFlowToolCallEvent, turnStartedAt: number | undefined): AcpSessionActivity {
  return {
    label: event.title.trim() || GENERIC_ACTIVITY_LABEL,
    activityStartedAt: event.timestamp,
    turnStartedAt,
  };
}

/**
 * Derive the agent's current activity from the session flow events.
 *
 * Only events of the current turn (after the latest prompt) are considered. The latest
 * activity-related update decides the label: a running tool call shows its title, thinking
 * and message streaming show a generic verb. When no structured activity is available, a
 * neutral generic label is returned. This relies solely on standard ACP session updates, so
 * it behaves the same for every ACP agent.
 */
export function getAcpSessionActivity(events: readonly AcpFlowEvent[]): AcpSessionActivity {
  const turnStartIndex = events.findLastIndex(e => e.kind === 'prompt');
  const turnStartedAt = turnStartIndex >= 0 ? events[turnStartIndex]?.timestamp : undefined;
  const turnEvents = events.slice(turnStartIndex + 1);

  const latest = turnEvents.findLast(isActivityEvent);
  if (latest?.kind === 'tool_call' && latest.status === 'running') {
    return toolCallActivity(latest, turnStartedAt);
  }
  if (latest?.kind === 'thinking') {
    return { label: THINKING_ACTIVITY_LABEL, activityStartedAt: latest.timestamp, turnStartedAt };
  }
  if (latest?.kind === 'agent_message') {
    return { label: RESPONDING_ACTIVITY_LABEL, activityStartedAt: latest.timestamp, turnStartedAt };
  }

  // The latest tool call has finished: another tool call of this turn may still be running.
  const runningToolCall = turnEvents.findLast(isRunningToolCall);
  if (runningToolCall) {
    return toolCallActivity(runningToolCall, turnStartedAt);
  }

  return { label: GENERIC_ACTIVITY_LABEL, turnStartedAt };
}

/**
 * Format an elapsed duration in a compact form, e.g. `5s`, `2m 05s`, `1h 03m`.
 * Negative durations are clamped to zero.
 */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}
