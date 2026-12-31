<script lang="ts">
import { faFolder } from '@fortawesome/free-regular-svg-icons';
import { faPlus } from '@fortawesome/free-solid-svg-icons';
import { Icon } from '@podman-desktop/ui-svelte/icons';

import { projectInfos } from '/@/kaiden/stores/projects';

import { isProjectUrl } from './project-utils';
import ProjectAddDialog from './ProjectAddDialog.svelte';
import ProjectStartMenu from './ProjectStartMenu.svelte';

interface Props {
  /** Current URL, to highlight the open project. */
  url: string;
}

let { url }: Props = $props();

let adding = $state(false);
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
    {#each $projectInfos as project (project.name)}
      {@const selected = isProjectUrl(url, project.name)}
      <li
        class={[
          'group/project flex items-center',
          selected
            ? 'text-(--pd-global-nav-icon-selected) bg-(--pd-global-nav-icon-selected-bg)'
            : 'hover:text-(--pd-global-nav-icon-hover) hover:bg-(--pd-global-nav-icon-hover-bg)',
        ]}>
        <a
          href="/projects/{encodeURIComponent(project.name)}"
          title={project.path}
          aria-current={selected ? 'page' : undefined}
          class="flex items-center gap-2 grow min-w-0 pl-4 pr-2 py-1.5">
          <Icon icon={faFolder} size="sm" />
          <span class="truncate">{project.displayName}</span>
        </a>
        <ProjectStartMenu {project} />
      </li>
    {/each}
  </ul>
</section>

{#if adding}
  <ProjectAddDialog
    onclose={(): void => {
      adding = false;
    }} />
{/if}
