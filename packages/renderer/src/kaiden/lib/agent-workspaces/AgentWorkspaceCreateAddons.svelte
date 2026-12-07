<script lang="ts">
import { faPuzzlePiece } from '@fortawesome/free-solid-svg-icons';
import type { Addon } from '@openkaiden/api';
import { Expandable, SearchInput } from '@podman-desktop/ui-svelte';
import { Icon } from '@podman-desktop/ui-svelte/icons';

import IconImage from '/@/lib/appearance/IconImage.svelte';

import { AddonUtils } from './addon-utils';

interface Props {
  addons: Addon[];
  selectedAddonIds: string[];
  agentName?: string;
  agentAddonImages?: string[];
}

let { addons, selectedAddonIds = $bindable(), agentName, agentAddonImages = [] }: Props = $props();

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
      {#if agentAddonImages.length > 0}
        <p class="text-xs text-(--pd-content-card-text) opacity-70">
          Always included with {agentName ?? 'the agent'}:
          <span class="font-mono">{agentAddonImages.join(', ')}</span>
        </p>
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
                <div
                  class="rounded-lg border bg-(--pd-content-card-inset-bg) px-4 py-3 flex flex-row items-start gap-3
                    {added ? 'border-(--pd-status-running)' : 'border-(--pd-content-card-border)'}">
                  <div class="w-7 h-7 shrink-0 rounded-md bg-(--pd-content-card-bg) flex items-center justify-center">
                    <IconImage image={addon.icon} alt="" class="w-5 h-5">
                      <Icon icon={faPuzzlePiece} size="sm" class="text-(--pd-content-card-icon)" />
                    </IconImage>
                  </div>
                  <div class="flex flex-col gap-1 min-w-0">
                    <span class="text-sm font-medium text-(--pd-modal-text)">{addon.displayName}</span>
                    <span class="text-xs text-(--pd-content-card-text) opacity-70">
                      {[addon.version, addon.description].filter(Boolean).join(' · ')}
                    </span>
                    <button
                      class="self-start text-xs font-semibold cursor-pointer
                        {added ? 'text-(--pd-status-running)' : 'text-(--pd-link)'}"
                      aria-label="{added ? 'Remove' : 'Add'} {addon.displayName}"
                      aria-pressed={added}
                      onclick={(): void => toggle(addon.id)}>
                      {added ? '✓ Added' : '+ Add'}
                    </button>
                  </div>
                </div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </Expandable>
</div>
