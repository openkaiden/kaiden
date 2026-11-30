<script lang="ts">
import { faRobot } from '@fortawesome/free-solid-svg-icons/faRobot';
import { EmptyScreen } from '@podman-desktop/ui-svelte';
</script>

<EmptyScreen title="No agent sandboxes" icon={faRobot}>
  <span class="text-(--pd-content-text)">
    Agent sandboxes will appear here once created.
  </span>
</EmptyScreen>
