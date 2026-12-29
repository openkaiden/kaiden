<script lang="ts">
import { faPlus } from '@fortawesome/free-solid-svg-icons';
import { Icon } from '@podman-desktop/ui-svelte/icons';

import { acpSessions } from '/@/kaiden/stores/acp-sessions.svelte';
import { allOpenshellSandboxes } from '/@/kaiden/stores/openshell-sandboxes';
import { projectInfos } from '/@/kaiden/stores/projects';

import { buildProjectTree, loadCollapsedProjects, saveCollapsedProjects } from './project-tree';
import ProjectAddDialog from './ProjectAddDialog.svelte';
import ProjectNavigationItem from './ProjectNavigationItem.svelte';

interface Props {
  /** Current URL, to highlight the open project or sandbox. */
  url: string;
}

let { url }: Props = $props();

let adding = $state(false);
let collapsed = $state(loadCollapsedProjects());

const tree = $derived(buildProjectTree($projectInfos, $allOpenshellSandboxes, $acpSessions));

function toggle(name: string): void {
  collapsed = collapsed.includes(name) ? collapsed.filter(other => other !== name) : [...collapsed, name];
  saveCollapsedProjects(collapsed);
}
</script>

<section class="flex flex-col grow min-h-0 mt-3 text-sm text-(--pd-global-nav-icon)" aria-labelledby="projects-navigation-title">
  <div class="flex items-center justify-between pl-4 pr-2 py-1">
    <span id="projects-navigation-title" class="text-xs font-semibold">Projects</span>
    <button
      type="button"
      class="flex items-center justify-center size-6 rounded-sm hover:text-(--pd-global-nav-icon-hover) hover:bg-(--pd-global-nav-icon-hover-bg)"
      title="Add a project"
      aria-label="Add a project"
      onclick={(): void => {
        adding = true;
      }}>
      <Icon icon={faPlus} size="xs" />
    </button>
  </div>
  <ul class="overflow-y-auto min-h-0">
    {#each tree as node (node.project.name)}
      <ProjectNavigationItem
        node={node}
        url={url}
        collapsed={collapsed.includes(node.project.name)}
        ontoggle={(): void => toggle(node.project.name)} />
    {/each}
  </ul>
</section>

{#if adding}
  <ProjectAddDialog
    onclose={(): void => {
      adding = false;
    }} />
{/if}
