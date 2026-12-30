<script lang="ts">
import { faFolder } from '@fortawesome/free-regular-svg-icons';
import { faChevronDown, faChevronRight } from '@fortawesome/free-solid-svg-icons';
import { Icon } from '@podman-desktop/ui-svelte/icons';
import humanizeDuration from 'humanize-duration';

import { getAgentIcon } from '/@/kaiden/lib/agent-sandboxes/agent-utis';
import { agentInfos } from '/@/kaiden/stores/agents';

import type { ProjectNode, ProjectSandboxState } from './project-tree';
import { isPageOpen } from './project-utils';

interface Props {
  node: ProjectNode;
  /** Current URL, to highlight the open project or sandbox. */
  url: string;
  collapsed: boolean;
  ontoggle: () => void;
}

let { node, url, collapsed, ontoggle }: Props = $props();

const SELECTED = 'text-(--pd-global-nav-icon-selected) bg-(--pd-global-nav-icon-selected-bg)';
const NOT_SELECTED = 'hover:text-(--pd-global-nav-icon-hover) hover:bg-(--pd-global-nav-icon-hover-bg)';

const DOT_COLORS: Record<ProjectSandboxState, string> = {
  attention: 'bg-(--pd-status-waiting)',
  running: 'bg-(--pd-status-running)',
  error: 'bg-(--pd-status-dead)',
  stopped: 'bg-(--pd-status-not-running)',
};

const project = $derived(node.project);
const projectPage = $derived(`/projects/${encodeURIComponent(project.name)}`);
const projectSelected = $derived(isPageOpen(url, projectPage));

function formatAge(createdAt: string): string {
  return humanizeDuration(Date.now() - Date.parse(createdAt), { round: true, largest: 1 });
}
</script>

<li>
  <div class={['flex items-center pl-1', projectSelected ? SELECTED : NOT_SELECTED]}>
    {#if node.sandboxes.length > 0}
      <button
        type="button"
        class="flex items-center justify-center size-5 shrink-0"
        aria-expanded={!collapsed}
        aria-label="Sandboxes of {project.displayName}"
        onclick={ontoggle}>
        <Icon icon={collapsed ? faChevronRight : faChevronDown} size="xs" />
      </button>
    {:else}
      <span class="size-5 shrink-0"></span>
    {/if}
    <a
      href={projectPage}
      title={project.path}
      aria-current={projectSelected ? 'page' : undefined}
      class="flex items-center gap-2 grow min-w-0 pl-1 pr-3 py-1.5">
      <Icon icon={faFolder} size="sm" />
      <span class="truncate">{project.displayName}</span>
      {#if collapsed && node.needsAttention}
        <span class="size-2 shrink-0 ml-auto rounded-full {DOT_COLORS.attention}" title="A sandbox needs input"></span>
        <span class="sr-only">A sandbox needs input</span>
      {/if}
    </a>
  </div>

  {#if !collapsed && node.sandboxes.length > 0}
    <ul aria-label="Sandboxes of {project.displayName}">
      {#each node.sandboxes as sandbox (sandbox.id)}
        {@const page = `/agent-sandboxes/${encodeURIComponent(sandbox.id)}`}
        {@const selected = isPageOpen(url, page)}
        {@const agent = $agentInfos.find(info => info.id === sandbox.agentId)}
        {@const agentIcon = getAgentIcon(agent)}
        <li>
          <a
            href="{page}/overview"
            title="{sandbox.name} · {sandbox.stateLabel}"
            aria-current={selected ? 'page' : undefined}
            class={['group/sandbox flex items-center gap-2 pl-9 pr-3 py-1', selected ? SELECTED : NOT_SELECTED]}>
            <span class="size-2 shrink-0 rounded-full {DOT_COLORS[sandbox.state]}"></span>
            <span class="truncate">{sandbox.shortName}</span>
            <span class="sr-only">{sandbox.stateLabel}</span>
            <span class="hidden group-hover/sandbox:flex group-focus-visible/sandbox:flex items-center gap-1.5 shrink-0 ml-auto text-xs">
              {#if agentIcon}
                <img src={agentIcon} alt={agent?.name} class="size-3.5" />
              {/if}
              {#if sandbox.createdAt}
                <span>{formatAge(sandbox.createdAt)}</span>
              {/if}
            </span>
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</li>
