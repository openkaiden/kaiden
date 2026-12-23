<script lang="ts">
import { faRocket, faTrash } from '@fortawesome/free-solid-svg-icons';

import { initializeDraftFromProject } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { withConfirmation } from '/@/lib/dialogs/messagebox-utils';
import ListItemButtonIcon from '/@/lib/ui/ListItemButtonIcon.svelte';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

interface Props {
  object: SandboxTemplateInfo;
}

let { object }: Props = $props();

function handleCreateWorkspace(): void {
  initializeDraftFromProject(object);
  handleNavigation({ page: NavigationPage.AGENT_WORKSPACE_CREATE });
}

function handleRemove(): void {
  withConfirmation(
    () => window.removeSandboxTemplate(object.id).catch(console.error),
    `remove template ${object.name}`,
  );
}
</script>

<div class="flex items-center gap-1">
  <ListItemButtonIcon title="Create sandbox" icon={faRocket} onClick={handleCreateWorkspace} />
  <ListItemButtonIcon title="Remove template" icon={faTrash} onClick={handleRemove} />
</div>
