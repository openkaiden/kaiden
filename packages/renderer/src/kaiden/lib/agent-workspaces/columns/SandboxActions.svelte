<script lang="ts">
import { faPlay, faStop, faTrash } from '@fortawesome/free-solid-svg-icons';
import { ErrorMessage } from '@podman-desktop/ui-svelte';

import {
  getSandboxRunAction,
  isSandboxRunActionEnabled,
  isSandboxTransitioning,
  runSandboxAction,
  waitForSandboxPhaseChange,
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
  const action = runAction;
  const previousPhase = object.phase;
  clearSandboxActionError(object.id);
  runActionPending = true;
  try {
    await runSandboxAction(object, action);
    // keep the action disabled until the sandbox leaves its previous phase
    await waitForSandboxPhaseChange(object.id, previousPhase);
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
  }, `remove workspace ${object.name}`);
}
</script>

{#if object.actionError}
  <ErrorMessage error={object.actionError} icon wrapMessage />
{/if}
<ListItemButtonIcon
  title={runAction === 'stop' ? 'Stop workspace' : 'Start workspace'}
  icon={runAction === 'stop' ? faStop : faPlay}
  onClick={handleStartStop}
  inProgress={busy}
  enabled={isSandboxRunActionEnabled(object.phase)} />
<ListItemButtonIcon title="Remove workspace" icon={faTrash} onClick={handleRemove} enabled={!isDeleting} />
