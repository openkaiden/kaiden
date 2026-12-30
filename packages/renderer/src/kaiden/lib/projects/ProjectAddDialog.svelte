<script lang="ts">
import { faFolder } from '@fortawesome/free-regular-svg-icons';
import { faCheck, faCircleInfo } from '@fortawesome/free-solid-svg-icons';
import { Button, ErrorMessage, Input, Link } from '@podman-desktop/ui-svelte';
import { Icon } from '@podman-desktop/ui-svelte/icons';
import { toast } from '@zerodevx/svelte-toast';
import { onDestroy } from 'svelte';

import { projectInfos } from '/@/kaiden/stores/projects';
import Dialog from '/@/lib/dialogs/Dialog.svelte';
import { handleNavigation } from '/@/navigation';
import { NavigationPage } from '/@api/navigation-page';
import type { ProjectFolderAnalysis, ProjectInfo } from '/@api/project-info';

import { formatGitDetails } from './project-utils';
import { projectValidator } from './project-validator';

interface Props {
  onclose: () => void;
  /** Called with the added project, or the one already using the folder. Defaults to opening its page. */
  onselect?: (project: ProjectInfo) => void;
}

let { onclose, onselect = openProject }: Props = $props();

const ANALYSIS_DELAY = 300;

let folder = $state('');
let analysis = $state<ProjectFolderAnalysis>();
let folderError = $state('');
// set once the user edits the name, which then no longer follows the folder
let editedName = $state<string>();
let creating = $state(false);
let createError = $state('');

let analysisTimer: number | undefined;
let lastRequest = 0;
let closed = false;

const existingNames = $derived($projectInfos.map(project => project.name));
const existingProject = $derived(analysis?.project);
const gitDetails = $derived(formatGitDetails(analysis));
const name = $derived(editedName ?? (analysis ? projectValidator.suggestName(analysis.path, existingNames) : ''));
const nameError = $derived(projectValidator.getNameValidationError(name, existingNames));
const canCreate = $derived(!!analysis && !existingProject && !nameError);
// hidden until the user edits the name, or has to because the folder does not give a valid one
const nameVisible = $derived(!!analysis && !existingProject && (editedName !== undefined || !!nameError));

let folderInput = $state<HTMLInputElement>();
let nameInput = $state<HTMLInputElement>();
let focusName = false;

$effect(() => folderInput?.focus());
$effect(() => {
  // the field also comes back while the user types another folder, which must keep the focus
  if (nameInput && focusName) {
    focusName = false;
    nameInput.focus();
  }
});

onDestroy(() => {
  closed = true;
  window.clearTimeout(analysisTimer);
});

function onFolderChange(value: string): void {
  folder = value;
  analysis = undefined;
  folderError = '';
  createError = '';
  window.clearTimeout(analysisTimer);
  const request = ++lastRequest;
  if (value) {
    analysisTimer = window.setTimeout(() => {
      analyze(value, request).catch(console.error);
    }, ANALYSIS_DELAY);
  }
}

async function analyze(path: string, request: number): Promise<void> {
  try {
    const result = await window.analyzeProjectFolder(path);
    // the folder may have changed in the meantime
    if (request === lastRequest) {
      analysis = result;
    }
  } catch (err: unknown) {
    console.error('Unable to analyze the project folder', err);
    if (request === lastRequest) {
      folderError = err instanceof Error ? err.message : String(err);
    }
  }
}

async function browse(): Promise<void> {
  try {
    const selected = await window.openDialog({ title: 'Select the project folder', selectors: ['openDirectory'] });
    if (selected?.[0]) {
      onFolderChange(selected[0]);
    }
  } catch (err: unknown) {
    console.error('Unable to select the project folder', err);
    folderError = err instanceof Error ? err.message : String(err);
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

async function onkeypress(event: KeyboardEvent): Promise<void> {
  if (event.key === 'Enter') {
    await addProject();
  }
}

function openProject(project: ProjectInfo): void {
  handleNavigation({ page: NavigationPage.PROJECT_DETAILS, parameters: { name: project.name } });
}

function select(project: ProjectInfo): void {
  onclose();
  onselect(project);
}

async function addProject(): Promise<void> {
  if (!analysis || !canCreate || creating) {
    return;
  }
  creating = true;
  createError = '';
  try {
    const project = await window.createProject({ name, path: analysis.path });
    if (!closed) {
      select(project);
    }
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

<Dialog title="Add a project" onclose={onclose}>
  {#snippet content()}
    <div class="flex flex-col gap-2.5 text-sm">
      <div>A project is the code your sandboxes work on.</div>
      <Input
        aria-label="Folder"
        aria-invalid={!!folderError}
        placeholder="~/code/my-project"
        inputClass="font-mono"
        value={folder}
        error={folderError}
        showError={false}
        oninput={(event): void => onFolderChange(event.currentTarget.value)}
        onkeypress={onkeypress}
        bind:element={folderInput}>
        {#snippet left()}
          <Icon icon={faFolder} class="mx-1 text-(--pd-input-field-icon)" />
        {/snippet}
        {#snippet right()}
          <Button type="secondary" class="shrink-0" onclick={browse}>Browse...</Button>
        {/snippet}
      </Input>

      {#if folderError}
        <ErrorMessage error={folderError} />
      {:else if existingProject}
        {@const project = existingProject}
        <div
          role="status"
          class="flex items-center gap-2 px-3 py-2 rounded-lg border border-(--pd-state-warning) bg-(--pd-content-bg)">
          <Icon icon={faCircleInfo} class="text-(--pd-state-warning)" />
          <span class="grow"><b>{project.displayName}</b> is already one of your projects.</span>
          <Link onclick={(): void => select(project)}>{onselect === openProject ? 'Open it' : 'Use it'}</Link>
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
          <Input
            aria-label="Name"
            aria-invalid={!!nameError}
            inputClass="font-mono"
            value={name}
            error={nameError}
            showError={false}
            oninput={onNameInput}
            onkeypress={onkeypress}
            bind:element={nameInput} />
        </label>
        {#if nameError}
          <ErrorMessage error={nameError} />
        {/if}
      {/if}

      {#if createError}
        <ErrorMessage error={createError} />
      {/if}
    </div>
  {/snippet}

  {#snippet validation()}
    {#if canCreate}
      <div class="flex items-center gap-1 h-full text-sm text-(--pd-modal-text)">
        <span class="truncate">
          Appears in the sidebar as <span class="font-mono text-(--pd-modal-header-text)">{name}</span>
        </span>
        {#if !nameVisible}
          <Link aria-label="Edit the name" onclick={editName}>Edit</Link>
        {/if}
      </div>
    {/if}
  {/snippet}

  {#snippet buttons()}
    <Button type="secondary" onclick={onclose}>Cancel</Button>
    <Button disabled={!canCreate} inProgress={creating} onclick={addProject}>Add project</Button>
  {/snippet}
</Dialog>
