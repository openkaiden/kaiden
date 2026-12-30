<script lang="ts">
import { faFolder } from '@fortawesome/free-regular-svg-icons';
import { faCheck, faCircleInfo } from '@fortawesome/free-solid-svg-icons';
import { Button, CloseButton, ErrorMessage, Link, Modal } from '@podman-desktop/ui-svelte';
import { Icon } from '@podman-desktop/ui-svelte/icons';
import { toast } from '@zerodevx/svelte-toast';
import { onDestroy } from 'svelte';

import { projectInfos } from '/@/kaiden/stores/projects';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { SandboxTemplateAnalysis } from '/@api/sandbox-template-info';

import { findProjectByFolder, formatGitRemote, getProjectNameError, suggestProjectName } from './project-utils';

interface Props {
  onclose: () => void;
}

let { onclose }: Props = $props();

const ANALYSIS_DELAY = 300;

let folder = $state('');
let analysis = $state<SandboxTemplateAnalysis>();
let folderError = $state('');
// set once the user edits the name, which then no longer follows the folder
let editedName = $state<string>();
let creating = $state(false);
let createError = $state('');

let analysisTimer: number | undefined;

const existingNames = $derived($projectInfos.map(project => project.name));
const existingProject = $derived(analysis ? findProjectByFolder(analysis.folder, $projectInfos) : undefined);
const gitDetails = $derived.by(() => {
  const branch = analysis?.gitBranch;
  if (analysis?.gitRepository) {
    return ['git remote', formatGitRemote(analysis.gitRepository), ...(branch ? ['·', branch] : [])].join(' ');
  }
  return branch ? `git branch ${branch}` : undefined;
});
const name = $derived(editedName ?? (analysis ? suggestProjectName(analysis.folder, existingNames) : ''));
const nameError = $derived(getProjectNameError(name, existingNames));
const canCreate = $derived(!!analysis && !existingProject && !nameError);
// hidden until the user edits the name, or has to because the folder does not give a valid one
const nameVisible = $derived(!!analysis && !existingProject && (editedName !== undefined || !!nameError));

let focusName = false;

onDestroy(() => window.clearTimeout(analysisTimer));

function onFolderChange(value: string): void {
  folder = value;
  analysis = undefined;
  folderError = '';
  createError = '';
  window.clearTimeout(analysisTimer);
  if (value) {
    analysisTimer = window.setTimeout(() => {
      analyze(value).catch(console.error);
    }, ANALYSIS_DELAY);
  }
}

async function analyze(path: string): Promise<void> {
  try {
    const result = await window.analyzeSandboxTemplate(path);
    // the folder may have changed in the meantime
    if (path === folder) {
      analysis = result;
    }
  } catch (err: unknown) {
    console.error('Unable to analyze the project folder', err);
    if (path === folder) {
      folderError = err instanceof Error ? err.message : String(err);
    }
  }
}

async function browse(): Promise<void> {
  const selected = await window.openDialog({ title: 'Select the project folder', selectors: ['openDirectory'] });
  if (selected?.[0]) {
    onFolderChange(selected[0]);
  }
}

function onNameInput(event: Event & { currentTarget: HTMLInputElement }): void {
  editedName = event.currentTarget.value;
  createError = '';
}

function editName(): void {
  focusName = true;
  editedName = name;
}

function focusEditedName(input: HTMLInputElement): void {
  // the field also comes back while the user types another folder, which must keep the focus
  if (focusName) {
    focusName = false;
    input.focus();
  }
}

async function onkeydown(event: KeyboardEvent): Promise<void> {
  if (event.key === 'Enter') {
    await addProject();
  }
}

function openProject(projectName: string): void {
  onclose();
  handleNavigation({ page: NavigationPage.PROJECT_DETAILS, parameters: { name: projectName } });
}

async function addProject(): Promise<void> {
  if (!analysis || !canCreate || creating) {
    return;
  }
  creating = true;
  createError = '';
  try {
    const project = await window.createProject({ name, path: analysis.folder });
    openProject(project.name);
    // rendered as HTML: a project name only has letters, digits and hyphens
    toast.push(`Added <b>${project.name}</b> to your projects`);
  } catch (err: unknown) {
    console.error('Unable to add the project', err);
    createError = err instanceof Error ? err.message : String(err);
  } finally {
    creating = false;
  }
}
</script>

<Modal name="Add a project" onclose={onclose}>
  <div class="flex items-center gap-2.5 px-5 pt-4 pb-3">
    <div class="flex items-baseline gap-2.5 grow">
      <span class="text-base font-semibold text-(--pd-modal-header-text)">Add a project</span>
      <span class="text-sm text-(--pd-modal-text)">A project is the code your sandboxes work on.</span>
    </div>
    <CloseButton onclick={onclose} />
  </div>

  <div class="flex flex-col gap-2.5 px-5 pb-1.5 text-sm text-(--pd-modal-text)">
    <div
      class="flex items-center gap-2 h-11 pl-3 pr-1.5 rounded-lg border border-(--pd-input-field-stroke) focus-within:border-(--pd-input-field-hover-stroke) bg-(--pd-content-bg)">
      <Icon icon={faFolder} class="text-(--pd-input-field-icon)" />
      <input
        class="grow min-w-0 font-mono bg-transparent outline-hidden text-(--pd-input-field-focused-text) placeholder:text-(--pd-input-field-placeholder-text)"
        aria-label="Folder"
        aria-invalid={!!folderError}
        placeholder="~/code/my-project"
        spellcheck="false"
        value={folder}
        oninput={(event): void => onFolderChange(event.currentTarget.value)}
        onkeydown={onkeydown}
        {@attach (input): void => input.focus()} />
      <Button type="secondary" onclick={browse}>Browse...</Button>
    </div>

    {#if folderError}
      <ErrorMessage error={folderError} />
    {:else if existingProject}
      {@const project = existingProject}
      <div
        role="status"
        class="flex items-center gap-2 px-3 py-2 rounded-lg border border-(--pd-state-warning) bg-(--pd-content-bg)">
        <Icon icon={faCircleInfo} class="text-(--pd-state-warning)" />
        <span class="grow"><b>{project.displayName}</b> is already one of your projects.</span>
        <Link onclick={(): void => openProject(project.name)}>Open it</Link>
      </div>
    {:else if analysis}
      <div role="status" class="flex items-center gap-2">
        <Icon icon={faCheck} size="sm" class="text-(--pd-status-running)" />
        <span class="truncate">{gitDetails ?? 'Folder found'}</span>
      </div>
    {:else}
      <div>Looks for the git remote and branch</div>
    {/if}

    {#if nameVisible}
      <label class="flex flex-col gap-1.5">
        Name
        <input
          class="h-9 px-3 rounded-lg border font-mono outline-hidden bg-(--pd-content-bg) text-(--pd-input-field-focused-text) {nameError
            ? 'border-(--pd-input-field-stroke-error)'
            : 'border-(--pd-input-field-stroke) focus:border-(--pd-input-field-hover-stroke)'}"
          aria-invalid={!!nameError}
          spellcheck="false"
          value={name}
          oninput={onNameInput}
          onkeydown={onkeydown}
          {@attach focusEditedName} />
      </label>
      {#if nameError}
        <ErrorMessage error={nameError} />
      {/if}
    {/if}

    {#if createError}
      <ErrorMessage error={createError} />
    {/if}
  </div>

  <div class="flex items-center gap-2 px-5 pt-3.5 pb-4.5">
    <div class="flex items-center gap-1 grow min-w-0 text-sm text-(--pd-modal-text)">
      {#if canCreate}
        <span class="truncate">
          Appears in the sidebar as <span class="font-mono text-(--pd-modal-header-text)">{name}</span>
        </span>
        {#if !nameVisible}
          <Link aria-label="Edit the name" onclick={editName}>Edit</Link>
        {/if}
      {/if}
    </div>
    <Button type="secondary" onclick={onclose}>Cancel</Button>
    <Button disabled={!canCreate} inProgress={creating} onclick={addProject}>Add project</Button>
  </div>
</Modal>
