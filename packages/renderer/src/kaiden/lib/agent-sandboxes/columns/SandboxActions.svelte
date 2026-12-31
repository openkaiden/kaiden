<script lang="ts">
import { faPlay, faStop, faTrash } from '@fortawesome/free-solid-svg-icons';
import { ErrorMessage } from '@podman-desktop/ui-svelte';

import {
  getSandboxRunAction,
  isSandboxRunActionEnabled,
  isSandboxTransitioning,
  startOrStopSandbox,
} from '/@/kaiden/lib/agent-sandboxes/sandbox-utils';
import SandboxMenu from '/@/kaiden/lib/agent-sandboxes/SandboxMenu.svelte';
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
// keeps the spinner immediate even before the derived store reaches this row
const busy = $derived(runActionPending || object.pendingAction !== undefined || isSandboxTransitioning(object.phase));

async function handleStartStop(): Promise<void> {
  clearSandboxActionError(object.id);
  runActionPending = true;
  try {
    await startOrStopSandbox(object, object.phase);
  } catch (error: unknown) {
    setSandboxActionError(object.id, String(error));
  } finally {
    runActionPending = false;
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
<SandboxMenu sandbox={object} />
