<script lang="ts">
import { onMount } from 'svelte';

import CodingAgentsPage from '/@/kaiden/lib/coding-agents/CodingAgentsPage.svelte';
import MCPDetails from '/@/kaiden/lib/mcp/MCPDetails.svelte';
import McpServerList from '/@/kaiden/lib/mcp/MCPServerList.svelte';
import ModelsCatalog from '/@/kaiden/lib/models/ModelsCatalog.svelte';
import SemanticRouterCreate from '/@/kaiden/lib/models/SemanticRouterCreate.svelte';
import SecretVaultCreate from '/@/kaiden/lib/secret-vault/SecretVaultCreate.svelte';
import SecretVaultDetails from '/@/kaiden/lib/secret-vault/SecretVaultDetails.svelte';
import SecretVaultList from '/@/kaiden/lib/secret-vault/SecretVaultList.svelte';
import SkillCreate from '/@/kaiden/lib/skills/SkillCreate.svelte';
import SkillDetails from '/@/kaiden/lib/skills/SkillDetails.svelte';
import SkillsList from '/@/kaiden/lib/skills/SkillsList.svelte';
import { parseExtensionListRequest } from '/@/lib/extensions/extension-list';
import ExtensionDetails from '/@/lib/extensions/ExtensionDetails.svelte';
import ExtensionList from '/@/lib/extensions/ExtensionList.svelte';
import Onboarding from '/@/lib/onboarding/Onboarding.svelte';
import ExperimentalPage from '/@/lib/preferences/ExperimentalPage.svelte';
import PreferencesContainerConnectionEdit from '/@/lib/preferences/PreferencesContainerConnectionEdit.svelte';
import Route from '/@/Route.svelte';
import { configurationProperties } from '/@/stores/configurationProperties';
import type { IConfigurationPropertyRecordedSchema } from '/@api/configuration/models.js';

import PreferencesDockerCompatibilityRendering from './docker-compat/PreferencesDockerCompatibilityRendering.svelte';
import PreferencesAuthenticationProvidersRendering from './PreferencesAuthenticationProvidersRendering.svelte';
import PreferencesCliToolsRendering from './PreferencesCliToolsRendering.svelte';
import PreferencesContainerConnectionRendering from './PreferencesContainerConnectionRendering.svelte';
import PreferencesKubernetesConnectionRendering from './PreferencesKubernetesConnectionRendering.svelte';
import PreferencesKubernetesContextsRendering from './PreferencesKubernetesContextsRendering.svelte';
import PreferencesOpenshellGatewaysRendering from './PreferencesOpenshellGatewaysRendering.svelte';
import PreferencesProviderRendering from './PreferencesProviderRendering.svelte';
import PreferencesProxiesRendering from './PreferencesProxiesRendering.svelte';
import PreferencesRegistriesEditing from './PreferencesRegistriesEditing.svelte';
import PreferencesRendering from './PreferencesRendering.svelte';
import PreferencesResourcesRendering from './PreferencesResourcesRendering.svelte';
import PreferencesVmConnectionRendering from './PreferencesVmConnectionRendering.svelte';
import { isDefaultScope } from './Util';

let properties: IConfigurationPropertyRecordedSchema[];
let defaultPrefPageId: string;

onMount(async () => {
  configurationProperties.subscribe(value => {
    properties = value;

    const iterator = value
      .filter(property => isDefaultScope(property.scope))
      .values()
      .next().value;

    if (iterator) {
      defaultPrefPageId = iterator.parentId.split('.')[0];
    }
  });
});
</script>

<div class="flex flex-col h-full bg-[var(--pd-invert-content-bg)]">
  <Route path="/*" breadcrumb="Preferences">
    {#if defaultPrefPageId !== undefined}
      <PreferencesRendering key={defaultPrefPageId} properties={properties} />
    {:else}
      empty
    {/if}
  </Route>
  <Route path="/experimental" breadcrumb="Experimental Features">
    <ExperimentalPage properties={properties}/>
  </Route>
  <Route path="/default/:key/*" breadcrumb="Preferences" let:meta>
    <PreferencesRendering key={meta.params.key} properties={properties} />
  </Route>
  <Route path="/provider/:providerInternalId/*" breadcrumb="Resources" let:meta navigationHint="details">
    <PreferencesProviderRendering providerInternalId={meta.params.providerInternalId} properties={properties} />
  </Route>
  <Route path="/provider-task/:providerInternalId/:taskId/*" breadcrumb="Resources" let:meta>
    <PreferencesProviderRendering
      providerInternalId={meta.params.providerInternalId}
      properties={properties}
      taskId={+meta.params.taskId} />
  </Route>
  <Route path="/resources" breadcrumb="Resources" navigationHint="root" let:meta>
    <PreferencesResourcesRendering focus={meta.query.focus}/>
  </Route>
  <Route path="/docker-compatibility" breadcrumb="Docker Compatibility">
    <PreferencesDockerCompatibilityRendering />
  </Route>
  <Route path="/registries" breadcrumb="Registries">
    <PreferencesRegistriesEditing />
  </Route>
  <Route path="/authentication-providers" breadcrumb="Authentication">
    <PreferencesAuthenticationProvidersRendering />
  </Route>
  <Route path="/cli-tools" breadcrumb="CLI Tools">
    <PreferencesCliToolsRendering />
  </Route>
  <Route path="/openshell/gateways" breadcrumb="OpenShell Gateways">
    <PreferencesOpenshellGatewaysRendering />
  </Route>
  <Route path="/coding-agents" breadcrumb="Coding Agents">
    <CodingAgentsPage />
  </Route>
  <Route path="/mcps/*" breadcrumb="MCPs" firstmatch>
    <Route path="/" breadcrumb="MCPs" let:meta>
      <McpServerList tab="{meta.query.tab}"/>
    </Route>
    <Route path="/:id/*" breadcrumb="MCP Details" let:meta>
      <MCPDetails id={decodeURIComponent(meta.params.id)} />
    </Route>
  </Route>
  <Route path="/models/*" breadcrumb="Models" firstmatch>
    <Route path="/" breadcrumb="Models">
      <ModelsCatalog />
    </Route>
    <Route path="/semantic-routers" breadcrumb="Semantic Routers">
      <ModelsCatalog initialCategory="router" />
    </Route>
    <Route path="/semantic-router/create" breadcrumb="Add Semantic Router">
      <SemanticRouterCreate />
    </Route>
  </Route>
  <Route path="/skills/*" breadcrumb="Skills" navigationHint="root" firstmatch>
    <Route path="/" breadcrumb="Skills" navigationHint="root">
      <SkillsList />
    </Route>
    <Route path="/create" breadcrumb="Create Skill" navigationHint="details">
      <SkillCreate />
    </Route>
    <Route path="/:name/*" let:meta breadcrumb="Skill Details" navigationHint="details">
      <SkillDetails name={decodeURIComponent(meta.params.name)} />
    </Route>
  </Route>
  <Route path="/secret-vault/*" breadcrumb="Secret Vault" navigationHint="root" firstmatch>
    <Route path="/" breadcrumb="Secret Vault" navigationHint="root">
      <SecretVaultList />
    </Route>
    <Route path="/create" breadcrumb="Add Secret" navigationHint="details">
      <SecretVaultCreate />
    </Route>
    <Route path="/:id/*" let:meta breadcrumb="Secret Details" navigationHint="details">
      <SecretVaultDetails id={decodeURIComponent(meta.params.id)} />
    </Route>
  </Route>
  <Route path="/extensions/*" breadcrumb="Extension Catalog" navigationHint="root" firstmatch>
    <Route path="/" breadcrumb="Extension Catalog" navigationHint="root" let:meta>
      {@const request = parseExtensionListRequest(meta)}
      <ExtensionList searchTerm={request.searchTerm} screen={request.screen} />
    </Route>
    <Route path="/details/:id/*" breadcrumb="Extension Details" let:meta navigationHint="details">
      <ExtensionDetails extensionId={meta.params.id} />
    </Route>
  </Route>
  <Route path="/kubernetes-contexts" breadcrumb="Kubernetes Contexts">
    <PreferencesKubernetesContextsRendering />
  </Route>
  <Route path="/proxies" breadcrumb="Proxy">
    <PreferencesProxiesRendering />
  </Route>

  <Route path="/onboarding/:extensionId" breadcrumb="Extension Onboarding" let:meta navigationHint="details">
    <Onboarding extensionIds={[meta.params.extensionId]} />
  </Route>

  <Route
    path="/container-connection/view/:provider/:name/:connection/*"
    breadcrumb="Container Engine"
    let:meta
    navigationHint="details">
    <PreferencesContainerConnectionRendering
      providerInternalId={meta.params.provider}
      name={meta.params.name}
      connection={meta.params.connection}
      properties={properties} />
  </Route>
  <Route
    path="/container-connection/edit/:provider/:name/*"
    breadcrumb="Container Engine"
    let:meta
    navigationHint="details">
    <PreferencesContainerConnectionEdit
      providerInternalId={meta.params.provider}
      name={meta.params.name}
      properties={properties} />
  </Route>
  <Route
    path="/kubernetes-connection/:provider/:apiUrlBase64/*"
    breadcrumb="Kubernetes Engine"
    let:meta
    navigationHint="details">
    <PreferencesKubernetesConnectionRendering
      providerInternalId={meta.params.provider}
      apiUrlBase64={meta.params.apiUrlBase64}
      properties={properties} />
  </Route>
  <Route
    path="/vm-connection/:provider/:name/*"
    breadcrumb="VM Engine"
    let:meta
    navigationHint="details">
    <PreferencesVmConnectionRendering
      providerInternalId={meta.params.provider}
      connectionName={meta.params.name} />
  </Route>
</div>
