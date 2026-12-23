<script lang="ts">
import { Button } from '@podman-desktop/ui-svelte';

import type { AcpFlowInactivityEvent, AcpInactivityChoice } from '/@api/acp-session-info';

interface Props {
  event: AcpFlowInactivityEvent;
  sessionId: string;
}

let { event, sessionId }: Props = $props();
let responding = $state(false);

const resolutionText = $derived(
  event.choice === 'stop'
    ? 'You stopped the turn.'
    : event.choice === 'wait'
      ? 'You chose to keep waiting.'
      : 'The agent resumed or the turn ended.',
);

async function handleChoice(choice: AcpInactivityChoice): Promise<void> {
  if (responding || event.resolved) return;
  responding = true;
  try {
    await window.respondToAcpRequest({
      sessionId,
      requestId: event.requestId,
      type: 'inactivity',
      data: { choice },
    });
  } catch (err: unknown) {
    console.error(`Failed to respond to inactivity prompt ${event.requestId} of session ${sessionId}`, err);
  } finally {
    responding = false;
  }
}
</script>

<div class="rounded-lg border bg-[var(--pd-content-card-bg)] px-4 py-3 text-sm text-[var(--pd-content-text)] {event.resolved ? 'border-[var(--pd-content-divider)]' : 'border-[var(--pd-status-waiting)]'}">
  <div>No update from the agent for {event.quietSeconds} seconds. The agent may still be working.</div>
  {#if event.resolved}
    <div class="mt-2 opacity-60">{resolutionText}</div>
  {:else}
    <div class="mt-2 flex items-center gap-2" role="toolbar">
      <Button
        type="primary"
        onclick={(): void => { handleChoice('wait').catch((e: unknown) => console.error(e)); }}
        disabled={responding}
      >
        Keep waiting
      </Button>
      <Button
        type="secondary"
        onclick={(): void => { handleChoice('stop').catch((e: unknown) => console.error(e)); }}
        disabled={responding}
      >
        Stop turn
      </Button>
    </div>
  {/if}
</div>
