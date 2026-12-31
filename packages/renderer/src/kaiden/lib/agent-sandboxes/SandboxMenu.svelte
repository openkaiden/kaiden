<script lang="ts">
import { faPlay } from '@fortawesome/free-solid-svg-icons';
import { DropdownMenu } from '@podman-desktop/ui-svelte';

import { initializeDraftForStartShortcut } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import type { SandboxInfoWithGateway } from '/@/kaiden/stores/openshell-sandboxes';
import { projectInfos } from '/@/kaiden/stores/projects';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';

import { getAgentId } from './sandbox-utils';

interface Props {
  sandbox: SandboxInfoWithGateway;
}

let { sandbox }: Props = $props();

const project = $derived($projectInfos.find(({ name }) => name === sandbox.project));
const template = $derived($sandboxTemplateInfos.find(({ id }) => id === sandbox.template));

function addToStartButton(): void {
  if (!project || !template) return;
  // the sandbox does not record its model: it is chosen in the wizard
  initializeDraftForStartShortcut(project, template, getAgentId(sandbox));
  handleNavigation({ page: NavigationPage.AGENT_SANDBOX_CREATE });
}
</script>

{#if project && template}
  <DropdownMenu title="More actions">
    <DropdownMenu.Item title="Add to the Start button…" icon={faPlay} onClick={addToStartButton} />
  </DropdownMenu>
{/if}
