<script lang="ts">
import { faPlus } from '@fortawesome/free-solid-svg-icons';
import { Button, FilteredEmptyScreen, NavPage, Table, TableColumn, TableRow } from '@podman-desktop/ui-svelte';

import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import NoLogIcon from '/@/lib/ui/NoLogIcon.svelte';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

import TemplateActions from './columns/TemplateActions.svelte';
import TemplateFolder from './columns/TemplateFolder.svelte';
import TemplateName from './columns/TemplateName.svelte';
import TemplateResources from './columns/TemplateResources.svelte';
import TemplateEmptyScreen from './TemplateEmptyScreen.svelte';

function navigateToCreate(): void {
  handleNavigation({ page: NavigationPage.TEMPLATE_CREATE });
}

type TemplateSelectable = SandboxTemplateInfo & { selected: boolean };

let searchTerm = $state('');

const filteredTemplates: TemplateSelectable[] = $derived.by(() => {
  const term = searchTerm.trim().toLowerCase();
  return $sandboxTemplateInfos
    .filter(p => !term || p.name.toLowerCase().includes(term) || p.folder.toLowerCase().includes(term))
    .map(p => ({ ...p, selected: false }));
});

const row = new TableRow<TemplateSelectable>({});

const nameColumn = new TableColumn<TemplateSelectable>('Name', {
  width: '2fr',
  renderer: TemplateName,
  comparator: (a, b): number => a.name.localeCompare(b.name),
});

const folderColumn = new TableColumn<TemplateSelectable>('Folder', {
  width: '2fr',
  renderer: TemplateFolder,
  comparator: (a, b): number => a.folder.localeCompare(b.folder),
});

const resourcesColumn = new TableColumn<TemplateSelectable>('Resources', {
  width: '2fr',
  renderer: TemplateResources,
});

const actionsColumn = new TableColumn<TemplateSelectable>('', {
  align: 'right',
  width: '80px',
  renderer: TemplateActions,
  overflow: true,
});

const columns = [nameColumn, folderColumn, resourcesColumn, actionsColumn];
</script>

<NavPage bind:searchTerm={searchTerm} title="Templates">
  {#snippet additionalActions()}
    <Button icon={faPlus} onclick={navigateToCreate}>New Template</Button>
  {/snippet}

  {#snippet content()}
    <div class="flex min-w-full h-full">
      {#if filteredTemplates.length === 0}
        {#if searchTerm}
          <FilteredEmptyScreen icon={NoLogIcon} kind="templates" bind:searchTerm={searchTerm} />
        {:else}
          <TemplateEmptyScreen />
        {/if}
      {:else}
        <Table
          kind="templates"
          data={filteredTemplates}
          columns={columns}
          row={row}
          defaultSortColumn="Name"
        />
      {/if}
    </div>
  {/snippet}
</NavPage>
