<script lang="ts">
import { faRocket, faTrash } from '@fortawesome/free-solid-svg-icons';
import { EmptyScreen } from '@podman-desktop/ui-svelte';
import { router } from 'tinro';

import { initializeDraftFromProject } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { withConfirmation } from '/@/lib/dialogs/messagebox-utils';
import DetailsPage from '/@/lib/ui/DetailsPage.svelte';
import ListItemButtonIcon from '/@/lib/ui/ListItemButtonIcon.svelte';
import NoLogIcon from '/@/lib/ui/NoLogIcon.svelte';
import { handleNavigation } from '/@/navigation';
import Route from '/@/Route.svelte';
import { NavigationPage } from '/@api/navigation-page';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import TemplateDetailsOverview from './TemplateDetailsOverview.svelte';

interface Props {
  templateId: string;
}

let { templateId }: Props = $props();

const template = $derived($sandboxTemplateInfos.find(p => p.id === templateId));

let detailsPage = $state<DetailsPage | undefined>();

$effect(() => {
  if (!template) {
    detailsPage?.close();
  }
});

function handleCreateWorkspace(current: SandboxTemplateInfo): void {
  initializeDraftFromProject(current);
  handleNavigation({ page: NavigationPage.AGENT_WORKSPACE_CREATE });
}

function handleRemove(): void {
  withConfirmation(
    async () => {
      try {
        await window.removeSandboxTemplate(templateId);
        router.goto('/templates');
      } catch (error: unknown) {
        console.error('Failed to remove project', error);
      }
    },
    `remove template ${template?.name ?? templateId}`,
  );
}
</script>

<DetailsPage title={template?.name ?? ''} bind:this={detailsPage}>
  {#snippet actionsSnippet()}
    {#if template}
      {@const current = template}
      <ListItemButtonIcon title="Create sandbox" icon={faRocket} onClick={(): void => handleCreateWorkspace(current)} />
    {/if}
    <ListItemButtonIcon
      title="Remove Template"
      onClick={handleRemove}
      icon={faTrash} />
  {/snippet}
  {#snippet contentSnippet()}
    {#if template}
      <Route path="/overview" breadcrumb="Overview" navigationHint="tab">
        <TemplateDetailsOverview {template} />
      </Route>
    {:else}
      <EmptyScreen title="Template not found" message="This template could not be found" icon={NoLogIcon} />
    {/if}
  {/snippet}
</DetailsPage>
