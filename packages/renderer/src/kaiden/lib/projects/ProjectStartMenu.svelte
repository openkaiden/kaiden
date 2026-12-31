<script lang="ts">
import { faPlay, faPlus } from '@fortawesome/free-solid-svg-icons';
import { Icon } from '@podman-desktop/ui-svelte/icons';

import { initializeDraftForProject } from '/@/kaiden/stores/agent-workspace-create-draft.svelte';
import { agentInfos } from '/@/kaiden/stores/agents';
import { sandboxTemplateInfos } from '/@/kaiden/stores/sandbox-templates';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { ProjectInfo } from '/@api/project-info';

import { getStartShortcutLabel, startShortcut } from './start-shortcuts';

interface Props {
  /** Its row must have the class `group/project`, to show the button on hover. */
  project: ProjectInfo;
}

let { project }: Props = $props();

const id = $props.id();
const ITEM = 'flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-left';
const ENABLED =
  'text-(--pd-dropdown-item-text) hover:text-(--pd-dropdown-item-hover-text) hover:bg-(--pd-dropdown-item-hover-bg)';
const DISABLED = 'text-(--pd-dropdown-disabled-item-text)';

const shortcuts = $derived(project.startShortcuts ?? []);

function openWizard(): void {
  initializeDraftForProject(project);
  handleNavigation({ page: NavigationPage.AGENT_SANDBOX_CREATE });
}
</script>

<button
  type="button"
  class="flex items-center justify-center size-6 shrink-0 mr-2 rounded-sm opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100 group-has-[:popover-open]/project:opacity-100 hover:text-(--pd-global-nav-icon-hover) hover:bg-(--pd-global-nav-icon-hover-bg)"
  title="Start a sandbox in {project.displayName}"
  aria-label="Start a sandbox in {project.displayName}"
  popovertarget={id}>
  <Icon icon={faPlus} size="xs" />
</button>

<!-- a popover is displayed above the page, so the scrolling list of projects does not cut it off -->
<div
  {id}
  popover="auto"
  role="group"
  aria-label="Start in {project.displayName}"
  class="inset-auto m-0 [position-area:bottom_span-right] [position-try-fallbacks:flip-block] w-56 p-1.5 rounded-md shadow-lg text-sm bg-(--pd-dropdown-bg) border border-(--pd-dropdown-ring)">
  <p class="px-2 pt-1 pb-1.5 text-xs font-semibold truncate text-(--pd-dropdown-item-text)">
    Start in {project.displayName}
  </p>
  {#each shortcuts as shortcut (shortcut.id)}
    {@const available = $sandboxTemplateInfos.some(template => template.id === shortcut.template)}
    <button
      type="button"
      class={[ITEM, available ? ENABLED : DISABLED]}
      disabled={!available}
      title={available ? undefined : 'This sandbox template no longer exists'}
      popovertarget={id}
      popovertargetaction="hide"
      onclick={(): Promise<void> => startShortcut(project, shortcut)}>
      <Icon icon={faPlay} size="xs" />
      <span class="grow truncate">{getStartShortcutLabel(shortcut, $sandboxTemplateInfos)}</span>
      <span class="shrink-0 text-xs opacity-70">
        {$agentInfos.find(agent => agent.id === shortcut.agent)?.name ?? shortcut.agent}
      </span>
    </button>
  {:else}
    <p class="px-2 py-1 text-xs text-(--pd-dropdown-item-text) opacity-70">Nothing on the Start button yet.</p>
  {/each}
  <hr class="my-1 border-(--pd-dropdown-divider)" />
  <button
    type="button"
    class={[ITEM, ENABLED]}
    popovertarget={id}
    popovertargetaction="hide"
    onclick={openWizard}>
    <Icon icon={faPlus} size="xs" />
    New sandbox…
  </button>
</div>
