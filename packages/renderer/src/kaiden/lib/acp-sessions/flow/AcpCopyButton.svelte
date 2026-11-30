<script lang="ts">
import { faCheck, faCopy } from '@fortawesome/free-solid-svg-icons';
import { Tooltip } from '@podman-desktop/ui-svelte';
import { Icon } from '@podman-desktop/ui-svelte/icons';
import { onDestroy } from 'svelte';

interface Props {
  text: string;
  /** Render a smaller button, for dense rows aligned with body text. */
  compact?: boolean;
}

let { text, compact = false }: Props = $props();

let copied = $state(false);
let copiedResetTimer: ReturnType<typeof setTimeout> | undefined;
let destroyed = false;

async function copyToClipboard(): Promise<void> {
  try {
    await window.clipboardWriteText(text);
  } catch (err: unknown) {
    console.error('Failed to copy to clipboard', err);
    return;
  }
  if (copiedResetTimer) clearTimeout(copiedResetTimer);
  if (destroyed) return;
  copied = true;
  copiedResetTimer = setTimeout(() => {
    copied = false;
    copiedResetTimer = undefined;
  }, 2000);
}

onDestroy(() => {
  destroyed = true;
  if (copiedResetTimer) clearTimeout(copiedResetTimer);
});
</script>

<Tooltip top tip={copied ? 'Copied!' : 'Copy'}>
  <button
    class="inline-flex items-center justify-center {compact ? 'w-5 h-5' : 'w-7 h-7'} rounded-md text-[var(--pd-content-text)] opacity-50 hover:opacity-100 hover:bg-[var(--pd-content-card-hover-bg)] transition-all"
    aria-label="Copy to clipboard"
    onclick={copyToClipboard}
  >
    <Icon icon={copied ? faCheck : faCopy} class="text-xs" />
  </button>
</Tooltip>
