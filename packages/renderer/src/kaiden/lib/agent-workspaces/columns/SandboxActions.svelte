<script lang="ts">
import { faPlay, faStop, faTrash } from '@fortawesome/free-solid-svg-icons';
import { ErrorMessage } from '@podman-desktop/ui-svelte';

import {
  getSandboxRunAction,
  isSandboxRunActionEnabled,
  isSandboxTransitioning,
  startOrStopSandbox,
} from '/@/kaiden/lib/agent-workspaces/workspace-utils';
import {
  clearSandboxActionError,
  type SandboxInfoWithGateway,
  setSandboxActionError,
} from '/@/kaiden/stores/openshell-sandboxes';
import { withConfirmation } from '/@/lib/dialogs/messagebox-utils';
import ListItemButtonIcon from '/@/lib/ui/ListItemButtonIcon.svelte';

interface Props {
  object: SandboxInfoWithGateway;
}

let { object }: Props = $props();

const isDeleting = $derived(object.phase === 'Deleting');
const runAction = $derived(getSandboxRunAction(object.phase));
let runActionPending = $state(false);
// a start/stop was requested but the sandbox phase has not caught up yet
const busy = $derived(runActionPending || isSandboxTransitioning(object.phase));

async function handleStartStop(): Promise<void> {
  clearSandboxActionError(object.id);
  try {
    await startOrStopSandbox(object, object.phase, pending => (runActionPending = pending));
  } catch (error: unknown) {
    setSandboxActionError(object.id, String(error));
  }
}

function handleRemove(): void {
  withConfirmation(async () => {
    clearSandboxActionError(object.id);
    try {
      await window.deleteOpenshellSandbox(object.name, object.gatewayName);
    } catch (error: unknown) {
      setSandboxActionError(object.id, String(error));
    }
  }, `remove sandbox ${object.name}`);
}
</script>

{#if object.actionError}
  <ErrorMessage error={object.actionError} icon wrapMessage />
{/if}
<ListItemButtonIcon
  title={runAction === 'stop' ? 'Stop sandbox' : 'Start sandbox'}
  icon={runAction === 'stop' ? faStop : faPlay}
  onClick={handleStartStop}
  inProgress={busy}
  enabled={isSandboxRunActionEnabled(object.phase)} />
<ListItemButtonIcon title="Remove sandbox" icon={faTrash} onClick={handleRemove} enabled={!isDeleting} />
