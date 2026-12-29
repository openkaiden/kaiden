<script lang="ts">
import { faCheck, faPuzzlePiece, faXmark } from '@fortawesome/free-solid-svg-icons';
import type { Addon } from '@openkaiden/api';
import { Expandable, SearchInput } from '@podman-desktop/ui-svelte';
import { Icon } from '@podman-desktop/ui-svelte/icons';

import IconImage from '/@/lib/appearance/IconImage.svelte';

import { AddonUtils } from './addon-utils';

interface Props {
  addons: Addon[];
  selectedAddonIds: string[];
  agentName?: string;
  agentAddons?: { ociImage: string; addon?: Addon }[];
}

let { addons, selectedAddonIds = $bindable(), agentName, agentAddons = [] }: Props = $props();

const addonUtils = new AddonUtils();

let searchTerm = $state('');
let selectedCategory = $state<string | undefined>(undefined);

let chips: { label: string; category: string | undefined }[] = $derived([
  { label: 'All', category: undefined },
  ...addonUtils.getAddonCategories(addons).map(category => ({ label: category, category })),
]);
// count only the selected addons still in the catalog, like the create request
let selectedCount = $derived(addonUtils.getSelectedAddonImages(addons, selectedAddonIds).length);
let visibleAddons = $derived(addonUtils.filterAddons(addons, searchTerm, selectedCategory));

function toggle(id: string): void {
  selectedAddonIds = addonUtils.toggleAddon(selectedAddonIds, id);
}
</script>

<div class="rounded-xl border border-(--pd-content-card-border) bg-(--pd-content-card-bg) px-4 py-3">
  <Expandable expanded={false}>
    {#snippet title()}<span class="text-sm font-medium text-(--pd-modal-text)">Addons ({selectedCount} selected)</span>{/snippet}
    <div class="space-y-3 pt-3">
      {#if agentAddons.length > 0}
        <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
          {#each agentAddons as agentAddon (agentAddon.ociImage)}
            <div
              class="rounded-lg border border-(--pd-content-card-border) bg-(--pd-content-card-inset-bg) px-4 py-3 flex flex-row items-start gap-3"
              title={agentAddon.ociImage}>
              <div class="w-7 h-7 shrink-0 rounded-md bg-(--pd-content-card-bg) flex items-center justify-center">
                <IconImage image={agentAddon.addon?.icon} alt="" class="w-5 h-5">
                  <Icon icon={faPuzzlePiece} size="sm" class="text-(--pd-content-card-icon)" />
                </IconImage>
              </div>
              <div class="flex flex-col gap-1 min-w-0 grow">
                <div class="flex flex-row items-center gap-2">
                  <span class="text-sm font-medium text-(--pd-modal-text) truncate">
                    {agentAddon.addon?.displayName ?? agentAddon.ociImage}
                  </span>
                  <span class="ml-auto shrink-0 text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-full border border-(--pd-content-card-border-selected) text-(--pd-modal-text)">
                    Included
                  </span>
                </div>
                <span class="text-xs text-(--pd-content-card-text) opacity-70">
                  Always included with {agentName ?? 'the agent'}
                </span>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      <h3 class="text-xs font-semibold uppercase tracking-widest text-(--pd-content-card-text) opacity-70">
        Add from catalog
      </h3>

      {#if addons.length === 0}
        <p class="text-sm text-(--pd-content-card-text) opacity-70">No addons available yet.</p>
      {:else}
        <SearchInput bind:searchTerm title="addons" class="w-full" />

        <div class="flex flex-wrap gap-2">
          {#each chips as chip (chip.category ?? '')}
            <button
              class="text-xs px-3 py-1 rounded-full border cursor-pointer
                {selectedCategory === chip.category
                  ? 'border-(--pd-content-card-border-selected) text-(--pd-modal-text)'
                  : 'border-(--pd-content-card-border) text-(--pd-content-card-text)'}"
              aria-pressed={selectedCategory === chip.category}
              onclick={(): void => {
                selectedCategory = chip.category;
              }}>
              {chip.label}
            </button>
          {/each}
        </div>

        <!-- fixed height so filtering does not resize the section -->
        <div class="h-72 overflow-y-auto" data-testid="addons-results">
          {#if visibleAddons.length === 0}
            <p class="text-sm text-(--pd-content-card-text) opacity-70">No addons match your search.</p>
          {:else}
            <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
              {#each visibleAddons as addon (addon.id)}
                {@const added = selectedAddonIds.includes(addon.id)}
                <button
                  type="button"
                  class="rounded-lg border px-4 py-3 flex flex-row items-start gap-3 text-left cursor-pointer transition-colors
                    {added
                      ? 'border-(--pd-content-card-border-selected) bg-(--pd-content-card-hover-inset-bg)'
                      : 'border-(--pd-content-card-border) bg-(--pd-content-card-inset-bg) hover:bg-(--pd-content-card-hover-inset-bg)'}"
                  title={addon.ociImage}
                  aria-label="{added ? 'Remove' : 'Add'} {addon.displayName}"
                  aria-pressed={added}
                  onclick={(): void => toggle(addon.id)}>
                  <div class="w-7 h-7 shrink-0 rounded-md bg-(--pd-content-card-bg) flex items-center justify-center">
                    <IconImage image={addon.icon} alt="" class="w-5 h-5">
                      <Icon icon={faPuzzlePiece} size="sm" class="text-(--pd-content-card-icon)" />
                    </IconImage>
                  </div>
                  <div class="flex flex-col gap-1 min-w-0 grow">
                    <div class="flex flex-row items-center gap-2">
                      <span class="text-sm font-medium text-(--pd-modal-text) truncate">{addon.displayName}</span>
                      {#if addon.category}
                        <span class="shrink-0 text-[10px] uppercase tracking-wide px-2 py-0.5 rounded-full border border-(--pd-content-card-border) text-(--pd-content-card-text)">
                          {addon.category}
                        </span>
                      {/if}
                    </div>
                    <span class="text-xs text-(--pd-content-card-text) opacity-70">
                      {[addon.version, addon.description].filter(Boolean).join(' · ')}
                    </span>
                    <span class="flex flex-row items-center gap-1 text-xs font-semibold {added ? 'text-(--pd-modal-text)' : 'text-(--pd-link)'}">
                      {#if added}
                        <Icon icon={faCheck} size="xs" /> Added
                      {:else}
                        + Add
                      {/if}
                    </span>
                  </div>
                  {#if added}
                    <span class="shrink-0 text-(--pd-content-card-text)" aria-hidden="true">
                      <Icon icon={faXmark} size="sm" />
                    </span>
                  {/if}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </Expandable>
</div>
