<script lang="ts">
import { faArrowsRotate, faPlay, faStop, faTerminal, faTrash } from '@fortawesome/free-solid-svg-icons';
import { ErrorMessage, Tab } from '@podman-desktop/ui-svelte';
import { router } from 'tinro';

import AgentSandboxDetailsOverview from '/@/kaiden/lib/agent-sandboxes/AgentSandboxDetailsOverview.svelte';
import AgentSandboxDetailsSettings from '/@/kaiden/lib/agent-sandboxes/AgentSandboxDetailsSettings.svelte';
import AgentSandboxTerminal from '/@/kaiden/lib/agent-sandboxes/AgentSandboxTerminal.svelte';
import {
  getSandboxRunAction,
  isSandboxRunActionEnabled,
  isSandboxTransitioning,
  startOrStopSandbox,
} from '/@/kaiden/lib/agent-sandboxes/sandbox-utils';
import SandboxMenu from '/@/kaiden/lib/agent-sandboxes/SandboxMenu.svelte';
import { allOpenshellSandboxes } from '/@/kaiden/stores/openshell-sandboxes';
import { withConfirmation } from '/@/lib/dialogs/messagebox-utils';
import DetailsPage from '/@/lib/ui/DetailsPage.svelte';
import ListItemButtonIcon from '/@/lib/ui/ListItemButtonIcon.svelte';
import { getTabUrl, isTabSelected } from '/@/lib/ui/Util';
import Route from '/@/Route.svelte';

interface Props {
  workspaceId: string;
}

let { workspaceId }: Props = $props();

let configuration: Awaited<ReturnType<typeof window.getAgentSandboxConfiguration>> = $state({});
let configurationError: string | undefined = $state(undefined);

const workspaceSummary = $derived($allOpenshellSandboxes.find(ws => ws.id === workspaceId));

const status = $derived(workspaceSummary?.phase ?? 'Unknown');
const isRunning = $derived(status === 'Ready' || status === 'Deleting');
const inProgress = $derived(status === 'Provisioning' || status === 'Deleting');
const transitioning = $derived(isSandboxTransitioning(status));
const runAction = $derived(getSandboxRunAction(status));
// only a start/stop request, or the phases it moves through, blocks attaching a terminal.
// The list row's busier state also covers the other transitional phases because it has no terminal.
const startStopBusy = $derived(
  workspaceSummary?.pendingAction !== undefined || status === 'Starting' || status === 'Stopping',
);

let agentTerminalReconnectExhausted = $state(false);
let agentTerminalReconnect: (() => void) | undefined = $state(undefined);
let shellTerminalReconnectExhausted = $state(false);
let shellTerminalReconnect: (() => void) | undefined = $state(undefined);
// the reconnect action of the terminal tab currently shown, if its reconnect attempts are exhausted
const terminalReconnect = $derived.by(() => {
  if (isTabSelected($router.path, 'terminal-agent') && agentTerminalReconnectExhausted) return agentTerminalReconnect;
  if (isTabSelected($router.path, 'terminal-shell') && shellTerminalReconnectExhausted) return shellTerminalReconnect;
  return undefined;
});

let wasFound = false;
$effect(() => {
  if (workspaceSummary) {
    wasFound = true;
  } else if (wasFound) {
    router.goto('/agent-sandboxes');
  }
});

$effect(() => {
  configurationError = undefined;
  let current = true;
  window
    .getAgentSandboxConfiguration(workspaceId)
    .then(config => {
      if (current) configuration = config;
    })
    .catch((err: unknown) => {
      if (current) configurationError = String(err);
    });
  return (): void => {
    current = false;
  };
});

async function handleTerminal(): Promise<void> {
  if (!isRunning && !inProgress) {
    await window.showMessageBox({
      title: 'Agent Sandbox',
      type: 'error',
      message: `Error can't open terminal on sandbox "${workspaceSummary?.name}"`,
      buttons: ['OK'],
    });
  }
  router.goto(`/agent-sandboxes/${encodeURIComponent(workspaceId)}/terminal-agent`);
}

async function handleStartStop(): Promise<void> {
  if (!workspaceSummary) return;
  const action = runAction;
  try {
    await startOrStopSandbox(workspaceSummary, status);
  } catch (error: unknown) {
    await window.showMessageBox({
      title: 'Agent Sandbox',
      type: 'error',
      message: `Error while ${action === 'stop' ? 'stopping' : 'starting'} sandbox "${workspaceSummary.name}": ${error}`,
      buttons: ['OK'],
    });
  }
}

function handleRemove(): void {
  withConfirmation(
    () => {
      if (workspaceSummary) {
        window.removeAgentSandbox(workspaceId, workspaceSummary.gatewayName).catch((error: unknown) => {
          console.error('Failed to remove agent sandbox', error);
        });
      }
      router.goto('/agent-sandboxes');
    },
    `remove sandbox ${workspaceSummary?.name ?? workspaceId}`,
  );
}
</script>

<DetailsPage title={workspaceSummary?.name ?? ''}>
  {#snippet actionsSnippet()}
    {#if isRunning && !startStopBusy && terminalReconnect}
      <ListItemButtonIcon
        title="Reconnect"
        onClick={terminalReconnect}
        icon={faArrowsRotate} />
    {/if}
    <ListItemButtonIcon
      title="Open Terminal"
      onClick={handleTerminal}
      icon={faTerminal}
      enabled={!startStopBusy} />
    <ListItemButtonIcon
      title={runAction === 'stop' ? 'Stop Sandbox' : 'Start Sandbox'}
      onClick={handleStartStop}
      icon={runAction === 'stop' ? faStop : faPlay}
      inProgress={startStopBusy || transitioning}
      enabled={isSandboxRunActionEnabled(status)} />
    <ListItemButtonIcon
      title="Remove Sandbox"
      onClick={handleRemove}
      icon={faTrash} />
    {#if workspaceSummary}
      <SandboxMenu sandbox={workspaceSummary} />
    {/if}
  {/snippet}
  {#snippet tabsSnippet()}
    <Tab title="Overview" selected={isTabSelected($router.path, 'overview')} url={getTabUrl($router.path, 'overview')} />
    <Tab
      title="Agent's Terminal"
      selected={isTabSelected($router.path, 'terminal-agent')}
      url={getTabUrl($router.path, 'terminal-agent')} />
    <Tab
      title="Shell Terminal"
      selected={isTabSelected($router.path, 'terminal-shell')}
      url={getTabUrl($router.path, 'terminal-shell')} />
    <!-- <Tab title="Files" selected={isTabSelected($router.path, 'files')} url={getTabUrl($router.path, 'files')} /> -->
    <Tab title="Settings" selected={isTabSelected($router.path, 'settings')} url={getTabUrl($router.path, 'settings')} />
  {/snippet}
  {#snippet contentSnippet()}
    <Route path="/overview" breadcrumb="Overview" navigationHint="tab">
      {#if configurationError}
        <ErrorMessage error={configurationError} />
      {/if}
      <AgentSandboxDetailsOverview {workspaceSummary} {configuration} />
    </Route>
    <Route path="/terminal-agent" breadcrumb="Agent's Terminal" navigationHint="tab">
      <AgentSandboxTerminal
        workspaceId={workspaceId}
        bind:reconnectExhausted={agentTerminalReconnectExhausted}
        bind:reconnect={agentTerminalReconnect} />
    </Route>
    <Route path="/terminal-shell" breadcrumb="Shell Terminal" navigationHint="tab">
      <AgentSandboxTerminal
        workspaceId={workspaceId}
        kind="shell"
        bind:reconnectExhausted={shellTerminalReconnectExhausted}
        bind:reconnect={shellTerminalReconnect} />
    </Route>
    <!-- <Route path="/files" breadcrumb="Files" navigationHint="tab">
      <AgentWorkspaceDetailsFiles />
    </Route> -->
    <Route path="/settings" breadcrumb="Settings" navigationHint="tab">
      <AgentSandboxDetailsSettings {workspaceId} {workspaceSummary} bind:configuration />
    </Route>
  {/snippet}
</DetailsPage>
