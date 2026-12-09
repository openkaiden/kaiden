<script lang="ts">
import type { SandboxTemplateInfo } from '/@api/sandbox-template-info';

interface Props {
  object: SandboxTemplateInfo;
}

let { object }: Props = $props();
</script>

<span
  class="text-(--pd-table-body-text) text-sm overflow-hidden text-ellipsis whitespace-nowrap"
  title={object.folder}>
  {object.folder}
</span>
