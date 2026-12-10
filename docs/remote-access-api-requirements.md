# Remote access — API requirements

Implements `remote-access-support-requirements.md` (R1–R18, AC1–AC9): the contract between Kaiden core and the extensions behind remote access.

- **A connection** — the way into a sandbox and what the details operate. SSH is the first one; core does not know that, and a connection never declares policy.
- **A policy contribution** — filesystem access added to a sandbox at creation. It knows nothing about connections, SSH or the details: the user selects the contributions to apply on the File System step, independently of remote access (2.2).

How a provider builds its SSH configuration, and how core styles the UI, are out of scope.

## 1. Extension API

Two new namespaces in `@openkaiden/api`:

```ts
namespace remoteAccess {
  /** Advertises `remote-access` for the calling extension. */
  export function registerConnection(connection: RemoteAccessConnection): Disposable;
}

namespace sandboxPolicy {
  /** Advertises `sandbox-policy-contributor` for the calling extension. */
  export function registerContributor(contributor: SandboxPolicyContributor): Disposable;
}

interface RemoteAccessConnection {
  /** Unique, prefixed with the extension id. */
  readonly id: string;
  /** Whether the connection can act right now, for example when its CLI is resolvable. */
  available(): boolean;
  /**
   * Reports a change that did not come from an operation, such as the CLI disappearing or the
   * configuration being edited. Core re-reads state and availability when it fires.
   * Defaults to `undefined`: core only refreshes after its own calls.
   */
  readonly onDidChange?: Event<void>;
  /** Details state. */
  getState(context: SandboxContext): Promise<RemoteAccessState>;
  /** Enables remote access from the details. */
  enable(context: SandboxContext): Promise<void>;
  /** Disables it. */
  disable(context: SandboxContext): Promise<void>;
}

interface RemoteAccessState {
  /** Whether remote access is currently enabled for the sandbox. */
  readonly enabled: boolean;
  /** Opaque text core does not interpret. Defaults to `undefined`. */
  readonly connectionString?: string;
}

interface SandboxContext {
  /** Gateway name, as accepted by `--gateway-name`. */
  readonly gatewayName: string;
  /** OpenShell workspace scope, as accepted by `--workspace`. */
  readonly workspaceScope: string;
  /** Sandbox name, as accepted by `--name`. */
  readonly sandboxName: string;
}

interface SandboxPolicyContributor {
  /** Unique, prefixed with the extension id. */
  readonly id: string;
  /** Name shown to the user when choosing the grants to apply. */
  readonly label: string;
  /** One-line explanation shown next to the label. Defaults to `undefined`. */
  readonly description?: string;
  /** Sandbox policy this extension needs. */
  contribute(context: SandboxContext): SandboxPolicyContribution | undefined;
}

interface SandboxPolicyContribution {
  /** Filesystem access processes inside the sandbox need. Defaults to `undefined`: no requirement. */
  readonly filesystem?: SandboxFilesystemContribution;
}

interface SandboxFilesystemContribution {
  /** Absolute paths processes inside the sandbox must be able to read. Defaults to an empty list. */
  readonly readOnly?: ReadonlyArray<string>;
  /** Absolute paths processes inside the sandbox must be able to write. Defaults to an empty list. */
  readonly readWrite?: ReadonlyArray<string>;
}
```

Registration rejects an empty or foreign `id`, a duplicate, a second connection while one is registered (accepting one that can never be used hides a real conflict) and a missing required member, naming the extension. Disposing unregisters; core disposes both registrations when their extension deactivates.

### 1.1 Connections

- `getState` resolves `enabled: true` with a `connectionString` when remote access is configured, and `enabled: false` when it is not. A rejection is the details error state: something is configured but cannot be trusted, such as an unreadable configuration or an entry that is not in effect.
- `enable` writes or repairs remote access and `disable` removes it. Neither restarts, recreates or modifies the sandbox, and neither touches the policy.
- `enable` is idempotent: the details action and the create path both call it, so a second call repairs in place.
- A rejection from `enable` or `disable` is logged and the action stays available; the extension reports the failure itself.
- `available()` is synchronous and cheap and gates enabling only: the wizard checkbox and the details' enable action. Reading state and disabling stay available, so a sandbox whose CLI has disappeared can still be cleaned up (R3, R9).
- A state or availability change that does not come from an operation — the CLI removed, the managed configuration edited — is reported through `onDidChange`, and core re-reads the details from it. Core subscribes when it registers the connection and disposes that subscription when the connection unregisters or its extension deactivates. A connection without the member is only refreshed after core's own calls.

### 1.2 Sandbox policy contributors

- `contribute` is called for the contributions the user selected, once per create, before the policy is applied, with the sandbox context. It is synchronous, cheap and may return `undefined`. Remote access does not affect whether it is called.
- Paths are files, directories or device nodes, each absolute and non-empty. An invalid contribution, or one that throws, is reported naming the extension and the field and skipped; the other contributors still apply.
- Merging is additive: `readWrite` and `readOnly` are unioned in registration order, duplicates collapse, and a path in both lists ends up read-write. The result joins the filesystem policy OpenShell gives the new sandbox, never a replacement.
- Disposing unregisters the contributor for future sandboxes; existing ones do not change, and installing a contributor changes no existing sandbox. The File System step lists the active contributors by `label`, with `description`, and the paths they currently grant.
- A contributor has no state, UI, callbacks or policy access, and nothing it declares can remove, weaken or redefine a default path or another contributor's grant. Landlock, process identity and the policy version stay core's: they have no additive merge.

## 2. Core requirements

### 2.1 Registries

- `RemoteAccessConnectionRegistry`: register, unregister, list, `isAvailable()` and the registered connection. One connection at a time: the wizard shows one checkbox and the details one section, so a second connection would have nowhere to appear. Per-connection UI is future work; this registry is the growth point.
- `SandboxPolicyContributorRegistry`: register, unregister, list, `listContributions(context)` (id, label, description, paths) and `collect(context, selectedIds?)`, which merges the selected contributions. Without a selection nothing applies; an unknown id fails naming it.

### 2.2 Create path

- Grants are independent of remote access. Core merges the contributions selected in `sandboxPolicyContributions` (3.3) into the sandbox's `filesystem` policy, read-write and read-only, once the sandbox is ready. Absent or empty selects nothing, so the sandbox keeps OpenShell's default filesystem policy; the configured network policy is applied exactly as it is today (R6).
- The merge is a union, never a replacement, so a grant only widens access. A selected id that is no longer registered fails the create before the sandbox is created; a failed application fails the create, as today.
- When `remoteAccess` (3.3) is `true` and a connection is available, core calls `enable` once the policy is applied, and catches a rejection: it is logged and the create stays successful. A failed create never calls `enable`. Creating without remote access writes no entry and changes no policy beyond the selected grants. Sandboxes created outside Kaiden are registered from the details (R11).

### 2.3 IPC and renderer

- `remote-access:isAvailable` resolves with `isAvailable()`: a connection is registered and its `available()` is true.
- `remote-access:getState` takes `{ gatewayName, workspaceScope, sandboxName }` and resolves `{ kind: 'none' }`, `{ kind: 'disabled' }`, `{ kind: 'enabled', connectionString? }` or `{ kind: 'error', error: string }`: no registered connection is `none`, a connection rejection is `error`, so the renderer never sees an IPC rejection.
- `remote-access:enable` and `remote-access:disable` take the same context and resolve with no value; a failure is reported by the extension (1.1) and does not reject the call, and re-reading state shows the result.
- Preload exposes the same operations. Core sends `remote-access-update` when a connection registers or unregisters, after `enable` or `disable`, and whenever the connection's `onDidChange` fires, so an external change refreshes the details as well.
- `sandbox-policy:listContributions` takes `{ gatewayName, workspaceScope, sandboxName }` and resolves `{ id, label, description?, readOnly, readWrite }[]` for the active contributors; invalid or throwing contributions are reported and skipped, and the call never rejects. The renderer re-reads it on `remote-access-update`, because contributors can register or unregister while the wizard is open.
- The handlers live in `RemoteAccessConnectionRegistry.init()` and `SandboxPolicyContributorRegistry.init()`, not in the plugin system. The renderer never imports main-process code, and core renders the wizard checkbox and the details section from these operations (R2, R3).

## 3. Changes to existing APIs

All of this is required.

### 3.1 Sandbox lifecycle

```ts
export interface SandboxListUpdateEvent {
  /** Gateway name, as accepted by `--gateway-name`. */
  readonly gatewayName: string;
  /** Names of the sandboxes Kaiden could read on that gateway. */
  readonly names: ReadonlyArray<string>;
}

export interface SandboxLifecycleEvent {
  /** Gateway name, as accepted by `--gateway-name`. */
  readonly gatewayName: string;
  /** Sandbox name, as accepted by `--name`. */
  readonly sandboxName: string;
}

export namespace openshell {
  /** Names of the gateways discovered on the host. Rejects until a read has succeeded. */
  export function getGatewayNames(): Promise<ReadonlyArray<string>>;
  export const onDidChangeGateways: Event<ReadonlyArray<string>>;
  export const onDidUpdateSandboxes: Event<SandboxListUpdateEvent>;
  export const onDidDeleteSandbox: Event<SandboxLifecycleEvent>;
}
```

These members report the gateways and sandboxes discovered on the host. `OpenShellGateway`, `onDidRegisterGateway` and `onDidUnregisterGateway` model a gateway an extension contributes, which is a different set, so neither substitutes for the other.

- `getGatewayNames` resolves with the latest names once a read has succeeded, and rejects while none ever has. A failed refresh never resolves `[]` or a reduced set, so "unreadable" is never mistaken for "no gateways".
- `onDidChangeGateways` fires whenever the set of discovered gateways changes, and never with a reduced set because a refresh failed.
- `onDidUpdateSandboxes` fires per gateway after every successful read, including the first, with the whole set of names. A failed or skipped read reports nothing, and an unreachable gateway keeps its last list. An extension activated after a read gets the next one, within a poll interval.
- `onDidDeleteSandbox` fires when Kaiden deletes a sandbox, and when a name present in one successful read for that gateway is absent from the next. A name that never appeared in a read cannot be deleted by a later one. Core also orders the transition against the calls it made: a sandbox whose remote access was enabled after the read began is not reported as deleted, because the absence belongs to a listing older than the sandbox that enable registered. A deletion is never an empty list, and there is no create event: `enable` covers creation.

### 3.2 OpenShell CLI metadata

```ts
export type CliToolInstallationSource = 'extension' | 'external';

interface CliToolInfo {
  // ...existing members

  /**
   * How the binary was found. New public member; `CliToolOptions`, `CliToolUpdateOptions` and the
   * internal tool already carry it. Defaults to `undefined` when the tool reports no source.
   */
  installationSource?: CliToolInstallationSource;
}
```

`installationSource` already exists on `CliToolOptions` and `CliToolUpdateOptions`; exposing it on `CliToolInfo` is new, and the union itself is unchanged, so consumers that switch on it keep working. `'extension'` is Kaiden's binary, `'external'` a binary the user configured or exposes on `PATH`, and `canInstall` (`installationSource !== 'external'`) still never offers a user-owned binary for install or uninstall.

`path` is the resolved absolute path, including for a `PATH` hit, and an entry quotes it as-is. It stays valid until the CLI changes; a re-resolved path is written by the next `enable`, and entries pointing at a previous executable are rewritten on `cli.onDidChange` and once on activation (R10). `CliTool.updateVersion` must honour an explicit `installationSource` and still force `'extension'` when none is given: an extension-driven update makes the binary Kaiden's, which is why the value is forced there (b7f8ac235d), and only configuration-driven re-discovery passes the source it read from `CliToolInfo`. Callers that pass no source keep today's behaviour, so this is an additive change to document in its own API PR. `cli.onDidChange` fires on create, dispose, uninstall (which clears `path`) and update; the `openshell` extension re-resolves on `openshell.binary.path` or `binary.resolution` changes. A `path` of `undefined` means no CLI: the enable action is hidden (R9) while entries stay visible.

### 3.3 Create request

```ts
interface AgentWorkspaceCreateOptions {
  // ...existing members

  /** Whether the sandbox is created with remote access. Defaults to `false`. */
  remoteAccess?: boolean;

  /** Ids of the policy contributions to apply. Defaults to no contribution: grants are opt-in. */
  sandboxPolicyContributions?: string[];
}
```

Both fields are sent over `agent-workspace:create` and are independent: a sandbox can get grants without remote access, and remote access without grants.

## 4. Extension contracts

Core resolves and enforces `extensionDependencies` as it already does; an extension whose dependency is missing contributes nothing. The chain is a packaging choice: it gives an ADE a way in, it does not make a policy contribution depend on `remote-access`.

| Extension           | Id                 | `extensionDependencies` | Registration                                                                                     |
| ------------------- | ------------------ | ----------------------- | ------------------------------------------------------------------------------------------------ |
| SSH Host            | `ssh-host-support` | —                       | `remoteAccess.registerConnection`; no policy contribution                                        |
| Generic ADE Support | `ade-support`      | `ssh-host-support`      | `sandboxPolicy.registerContributor`, `filesystem.readWrite: ['/dev/pts']`; no connection, no UI  |
| Visual Studio Code  | `vscode`           | `ade-support`           | `sandboxPolicy.registerContributor`, `filesystem.readWrite: ['/dev/ptmx']`; no connection, no UI |

The Visual Studio Code extension ships no vendor icon until the official asset and its trademark clearance are settled. SSH Host builds every entry from the context and never assumes the workspace. It reconciles the entries it adopts from the configuration on the first gateway set and the first sandbox list it observes, then removes an entry only on `onDidDeleteSandbox` or when its gateway leaves the set; a gateway whose list was never read proves nothing, so its entries stay. The ADE extensions add nothing but filesystem grants.

## 5. Compatibility and verification

- Additive only: new optional members, each documenting its default. `engines.kaiden` is bumped only if the minimum supported version changes.
- Required unit tests: connection validation, single connection, availability; contributor validation, contribution validation, merging (union, deduplication, read-write precedence), unregistration and a throwing contributor; policy construction from the selection with remote access on and off, a failed policy application skipping `enable`; the post-create `enable` call (called after the policy, skipped when the create fails or the connection is unavailable, errors isolated); a failed gateway refresh never emitting a reduced set; policy listing, opt-in selection, unknown-id failure; wizard/details gating.
