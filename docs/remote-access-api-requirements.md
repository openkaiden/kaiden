# Remote access — API requirements

Implements `remote-access-support-requirements.md` (R1–R17, AC1–AC10): the contract between Kaiden core and the extensions behind remote access. The support document carries the product rules; this document carries the technical contract.

- **A remote access provider** — the way into a sandbox and what the details operate. SSH is the first one; core does not know that, and a provider never declares filesystem paths.
- **A filesystem preset** — a named set of paths the sandbox creation wizard offers. An extension registers it at activation, next to the existing `HostPreset` (`workspace.registerHostPreset`); core applies the selected ones at creation.

How a provider builds its SSH configuration, and how core styles the UI, are out of scope.

## 1. Extension API

The provider lives in `openshell`, because its methods take `OpenShellSandboxParams`. The preset lives in `workspace`, next to its sibling `HostPreset`.

The default policy is a Kaiden-owned shape, not an OpenShell proto type: `@openkaiden/api` never exposes generated message types, so an SDK upgrade cannot change a published signature. Core maps the template to the create-time policy it sends, and keeps landlock, process and network policy as its own constants, as today.

```ts
export namespace openshell {
  /** Registers a remote access provider. Several may be registered; core uses one for now. */
  export function registerRemoteAccessProvider(provider: RemoteAccessProvider): Disposable;
}

export namespace workspace {
  /** Registers a filesystem preset the wizard can offer. The id is global: a duplicate is rejected. */
  export function registerFilesystemPreset(preset: FilesystemPreset): Disposable;
}

export namespace openshell {
  /** Registers the default sandbox policy OpenShell applies when a sandbox is created without one. */
  export function registerSandboxPolicyTemplate(template: SandboxPolicyTemplate): Disposable;
}

export interface SandboxPolicyTemplate {
  /** Policy version the gateway expects. Defaults to `1`. */
  readonly version?: number;
  /** Filesystem boundary the sandbox starts with. */
  readonly filesystem: SandboxFilesystemPolicy;
}

export interface SandboxFilesystemPolicy {
  /** Whether the sandbox work directory is writable. Defaults to `true`. */
  readonly includeWorkdir?: boolean;
  /** Absolute paths processes inside the sandbox can read. Defaults to an empty list. */
  readonly readOnly?: ReadonlyArray<string>;
  /** Absolute paths processes inside the sandbox can write. Defaults to an empty list. */
  readonly readWrite?: ReadonlyArray<string>;
}

export interface RemoteAccessProvider {
  /** Id of the provider, local to its extension: several providers may coexist. */
  readonly id: string;
  /** Name core shows when it has to name the provider. */
  readonly name: string;
  /** Provider-agnostic text core shows under the wizard checkbox and in the details section. When absent, those views show no provider text. */
  readonly description?: string;
  /** Whether the provider can act right now, and why not when it cannot. Gates enabling only. */
  getAvailability(): RemoteAccessAvailability;
  /**
   * Reports a change that did not come from an operation, such as the CLI disappearing or the
   * configuration being edited. Core re-reads state when it fires. When absent, core only refreshes
   * after its own operations.
   */
  readonly onDidChange?: Event<void>;
  /** Reads the state shown in the sandbox details. Rejects when remote access cannot be trusted. */
  getState(params: OpenShellSandboxParams): Promise<RemoteAccessState>;
  /** Writes or repairs remote access for the sandbox. Idempotent. */
  enable(params: OpenShellSandboxParams): Promise<void>;
  /** Removes remote access for the sandbox. */
  disable(params: OpenShellSandboxParams): Promise<void>;
}

export interface RemoteAccessAvailability {
  /** Whether the provider can act right now, for example when its CLI is resolvable. */
  readonly available: boolean;
  /** Text core shows where it already shows provider text, for example the missing CLI or platform. When absent, no reason is shown. */
  readonly reason?: string;
}

export interface RemoteAccessState {
  /** Whether remote access is currently enabled for the sandbox. */
  readonly enabled: boolean;
  /** How to reach the sandbox. When absent, the details show the enabled state without a connection. */
  readonly connection?: RemoteAccessConnection;
}

/** A connection core can show, copy, and act on when it knows the kind. */
export type RemoteAccessConnection =
  | { readonly kind: 'ssh'; readonly host: string }
  | { readonly kind: 'text'; readonly text: string };

export interface FilesystemPreset {
  /** Global id the wizard sends back at create time. Duplicates are rejected. */
  readonly id: string;
  /** Name the File System step shows. */
  readonly name: string;
  /** Text the File System step shows under the name. When absent, only the name is shown. */
  readonly description?: string;
  /** Absolute paths processes inside the sandbox must be able to read. Defaults to an empty list. */
  readonly readOnly?: ReadonlyArray<string>;
  /** Absolute paths processes inside the sandbox must be able to write. Defaults to an empty list. */
  readonly readWrite?: ReadonlyArray<string>;
}
```

Everything in that block is public: `@openkaiden/api` exports those types next to the namespaces.

Registration rules:

- A provider carries an `id` local to its extension: core knows the calling extension, so the pair identifies it and no extension can spoof another. Several providers coexist; which one core uses is a core rule (2.1), not an API limit.
- There is **one** default policy for every gateway: it is OpenShell's `restrictive_default_policy()` boundary, which is not release- or driver-specific, and a second registration is rejected. The extension that pins the OpenShell release (`extensions/openshell`) registers the template; core maps it and never reads extension files. That extension now owns policy data as well as the CLI, which is flagged for review (4).
- A preset takes a global `id` and a `name`, like `HostPreset`. `registerFilesystemPreset` rejects an empty or duplicated id, an empty name, a preset that adds no path, and any invalid path (2.2), naming the preset and the field.
- Both registrations throw synchronously when they refuse and return a `Disposable` when they accept; nothing is registered by a call that throws. Disposing unregisters; core disposes every registration when its extension deactivates.

A preset that depends on the sandbox is out of scope for this first API: the extensions that need one register constants, and adding a provider variant later is additive.

### 1.1 Remote access providers

- Core uses one provider for now, the one whose `(extension id, provider id)` sorts first, and states it in the support document. Per-provider UI is a core change only: the API accepts several providers from the start, so lifting the limit later breaks nothing.
- `getState` resolves `enabled: true` with a `connection` when remote access is configured, and `enabled: false` when it is not. A rejection is the details error state: something is configured but cannot be trusted, such as an unreadable configuration or an entry that is not in effect (R14).
- `enable` writes or repairs remote access and `disable` removes it. Neither restarts, recreates or modifies the sandbox, and neither touches filesystem presets (R11).
- `enable` is idempotent: core calls it after a create and the details action calls it later, so a second call repairs in place.
- **A rejection from `enable` or `disable` is surfaced by core**, which shows it to the user and keeps the action available (R16). The provider only rejects; it does not notify or swallow.
- `getAvailability()` is synchronous and cheap; only `available` gates the wizard checkbox and the details' enable action (R3, R9), and `reason` is shown next to them when the provider gives one. Reading state and disabling never depend on it.
- Core calls `getAvailability()` again on every refresh of the wizard and the details, so those views never rely on a cached answer or reason. A provider whose availability can change while a view is open implements `onDidChange`; core subscribes when it registers and disposes the subscription when it unregisters or its extension deactivates.
- Nothing here assumes SSH. Core only moves `OpenShellSandboxParams` in and `RemoteAccessState` out: a provider that exposes a tunnel, a port forward or a hosted endpoint satisfies the same contract. The SSH-specific behaviour lives in the support document (R10–R14) and in the extension.

### 1.2 Filesystem presets

- A preset is a value: it has no state, UI, callbacks or policy access, and nothing it declares can remove, weaken or redefine a default path or another preset. Landlock, process identity and the policy version stay core's (R5).
- Paths are files, directories or device nodes, validated as external input when the preset is registered (R5). Each path must be absolute POSIX, non-empty, at most 4096 characters, free of control characters and of any `..` segment. Normalisation is the only transformation: it collapses `.` and repeated separators and drops a trailing slash, and the normalised form is what gets deduplicated, listed and applied. Core refuses, centrally and for every extension, `/` itself and write access to `/proc`, `/sys` and their descendants; read-only paths there stay allowed. Nothing is truncated or guessed. Paths are applied as written and never resolved, so a symlinked device path is applied as the image presents it — which is why ADE Support declares both `/dev/pts` and `/dev/ptmx` and AC4 checks them.
- Merging is additive: `readWrite` and `readOnly` are unioned, duplicates collapse, and a path in both lists ends up read-write. The result is a set, so declaration order does not matter.

## 2. Core requirements

### 2.1 Registries

- `RemoteAccessProviderRegistry`: holds every registered provider under its `(extension id, provider id)` pair, rejects a duplicate pair, lists them, and exposes the one core uses for now — the smallest pair — with `getProvider()` and `getAvailability()`. The support document says the UI shows one provider.
- `SandboxPolicyTemplateRegistry`: holds the one registered template, rejects a second registration and hands core the template (2.2).
- `FilesystemPresetRegistry`: holds the registered presets under their global id (a duplicate is rejected at registration, 1), remembers which extension registered each one, and lists them for the wizard. `collect(selectedIds?)` resolves the union of the selected presets, or `undefined` when nothing is selected.

### 2.2 Create path

- Presets are independent of remote access. Core resolves the selected ids (`filesystemPresets`, 3.2); with nothing selected it sends **no** policy, so sandboxes keep today's behaviour exactly.
- With a selection, core needs a create-time policy, because the SDK states that `SandboxSpec.policy` is the "create-time sandbox policy (the safety boundary)" and that "sandbox-scoped `setPolicy` cannot introduce static fields later". The base of that policy is the registered template, mapped to the SDK policy core sends and merged with the selected paths; landlock, process and network policy stay core's constants.
- That default belongs to the extension that pins the OpenShell release, not to core: it lives in `extensions/openshell` next to `openshellVersion` and `openshellWindowsGatewayVersion` in `extensions/openshell/package.json`, and the extension registers it through `openshell.registerSandboxPolicyTemplate` (2.1). Core uses it for every gateway, whatever release or driver the gateway reports; a custom `openshell.gateway.binary.path`, a contributed gateway and the `docker` driver included. Core never reads extension files, and the extension never reads a sandbox.
- Per-release or per-driver defaults are deliberately not modelled: the pinned release builds its default from `restrictive_default_policy()`, which is the same everywhere. If OpenShell starts varying it by release, a later PR adds versioned defaults; until then one default keeps the contract and the check simple.
- Keeping the default honest is the openshell extension's job: the bump script that already updates `extensions/openshell/package.json` regenerates it through a script under `scripts/` (runnable locally), and that script, run against the pinned release, fails when the default differs from the gateway's or when a sandbox created with it does not get the same effective policy as one created without it (AC10). It needs a running gateway, so it is not a unit test: it runs from the gateway-capable `pr-check` job — the current runners have none, so wiring it needs a maintainer workflow change — and from the bump automation.
- The merge is a union, never a replacement: a sandbox created with presets differs from one created without them only by the selected paths. A create whose policy is refused fails before the sandbox exists.
- The configured network policy stays where it is today: applied once the sandbox is ready, through a `setPolicy` that keeps the current filesystem, so the selected paths survive it (R6). If that update fails, the create fails and the sandbox is deleted, as today.
- When `remoteAccess` (3.2) is `true`, core calls `enable` on the provider core uses once the sandbox is created, and surfaces a rejection. A failed create never calls `enable`. When no provider is registered or it is unavailable, core reports the skipped registration, naming the sandbox. Sandboxes created outside Kaiden are registered from the details (R11).
- Asking OpenShell upstream for a create-time field that adds filesystem paths to the gateway default, or for an API that returns the default policy, would remove the registered default entirely; until one exists, the default stays.

### 2.3 IPC and renderer

- `remote-access-provider-registry:getAvailability` resolves with `getAvailability()`, so the details can show the provider's reason when it cannot act.
- `remote-access-provider-registry:getState` takes `OpenShellSandboxParams` and resolves `{ kind: 'none' }`, `{ kind: 'disabled' }`, `{ kind: 'enabled', connection? }` or `{ kind: 'error', error: string }`: no provider is `none`, a rejection is `error`, and a provider's rejection shown to the user is not rewritten.
- `remote-access-provider-registry:enable` and `:disable` take the same parameters and resolve with no value; core surfaces a failure, and re-reading state shows the result.
- `remote-access-provider-registry:describe` resolves `{ kind: 'provider', name, description? }` for the provider core uses, or `{ kind: 'none' }` when none is registered.
- `filesystem-preset-registry:list` resolves the registered presets with the extension that registered each one; the call takes no sandbox parameters and never rejects (R6).
- Every handler validates the parameters before it calls a provider, against the rules Kaiden creates values with: a sandbox name matches `[a-z0-9-]+` (`AgentSandboxValidator`, `packages/api/src/agent-sandbox-validator.ts`) and a gateway id — the `gatewayId` value, which is the name the gateway reports — matches `GATEWAY_NAME_PATTERN` = `[a-z0-9][a-z0-9._-]*` (`packages/api/src/openshell-gateway-info.ts`). A contributed gateway whose id does not match is refused, not silently aliased. An invalid value is refused with a generic error, the original value is logged, and no provider is called.
- Core sends `remote-access-provider-registry:updated` when a provider registers or unregisters, after `enable` or `disable`, and whenever the provider's `onDidChange` fires. Core sends `filesystem-preset-registry:updated` when the set of registered presets changes.
- Channels are named after the owning registry, as `host-preset-registry:getHostPresets` and `host-preset-registry:updated` already are, and the handlers live in that registry, not in the plugin system. The renderer never imports main-process code, and core renders the wizard checkbox and the details section from these operations (R2, R3).
- The listing type (preset plus registering extension id) lives in `packages/api`, next to `AgentSandboxCreateOptions`: no extension calls an API with it.

## 3. API additions and changes

### 3.1 Gateway and sandbox discovery

```ts
export interface OpenShellDiscoveredGateway {
  /** Id of the gateway: the value `OpenShellBaseParams.gatewayId` takes, and what an SSH alias carries. */
  readonly id: string;
  /** Display name the gateway reports. Today the same value as `id`; they may diverge later. */
  readonly name: string;
}

export interface OpenShellGatewaysChangeEvent {
  /** Gateways Kaiden started observing. */
  readonly added: ReadonlyArray<OpenShellDiscoveredGateway>;
  /** Gateways Kaiden stopped observing. */
  readonly removed: ReadonlyArray<OpenShellDiscoveredGateway>;
}

export interface OpenShellSandboxesChangeEvent {
  /** Sandboxes Kaiden started observing, including ones created outside Kaiden. */
  readonly added: ReadonlyArray<OpenShellSandboxParams>;
  /** Sandboxes Kaiden stopped observing: deleted through Kaiden or gone from a successful read. */
  readonly removed: ReadonlyArray<OpenShellSandboxParams>;
}

export namespace openshell {
  /** Gateways Kaiden observed on the host. `undefined` until the first successful read; never an empty list as a stand-in for "unknown". */
  export function getDiscoveredGateways(): ReadonlyArray<OpenShellDiscoveredGateway> | undefined;
  /** Fires when the set of discovered gateways changes. The first successful read is reported as `added`. */
  export const onDidChangeDiscoveredGateways: Event<OpenShellGatewaysChangeEvent>;

  /** Sandboxes Kaiden observed on the gateway of `params`. `undefined` until the first successful read of that gateway; never an empty list as a stand-in for "unknown". */
  export function getDiscoveredSandboxes(
    params: OpenShellBaseParams,
  ): ReadonlyArray<OpenShellSandboxParams> | undefined;
  /** Fires when the set of discovered sandboxes changes. The first successful read of a gateway is reported as `added`. */
  export const onDidChangeDiscoveredSandboxes: Event<OpenShellSandboxesChangeEvent>;
}
```

These members report what Kaiden observed on the host, which is not the set the existing gateway members report. `onDidRegisterGateway`/`onDidUnregisterGateway` fire for a gateway definition an extension contributes, `onDidUpdateGateway` for its lifecycle, and none of them says whether the host still has it. A contributed gateway that was never started is registered but not discovered; a host gateway no extension contributed is discovered but never registered. SSH Host keeps entries per host gateway it observed, so it needs the discovered set (R15). The distinction is also in the JSDoc, because extension authors read the `.d.ts`.

- The snapshots are the data; the events keep them current. A consumer keeps its own map, seeds it from the getter, and applies the events. `undefined` means "not read yet", so a consumer never mistakes an unreadable host for an empty one and deletes what it owns (R15).
- Gateway values are `{ id, name }` objects rather than bare strings. `id` is the value every `OpenShellBaseParams.gatewayId` takes and the one an SSH alias carries; `name` is the display name. OpenShell gateways report a single name, so the two are equal today, and a caller uses `id` wherever the API asks for a gateway id.
- `getDiscoveredSandboxes` returns `undefined` until the first successful read of that gateway, and knows nothing about a gateway core never discovered. An entry for a sandbox on a gateway Kaiden never discovered is therefore not removed automatically; it is removed when that gateway is discovered and read, or by the user (R15).
- When a gateway is removed, its sandboxes are not reported as `removed`: the snapshot goes back to `undefined`, because the set is no longer observable, and consumers act on the gateway removal itself (R15). Reporting every sandbox of a vanished gateway as deleted would also delete entries Kaiden cannot prove gone.
- The events fire on change only, never after an unchanged poll. A gateway or sandbox that appears and disappears between two reads is not reported.
- `added` and `removed` pair with the reads: a sandbox first observed lands in `added`, one that disappears in `removed`. Core orders them against its own create path: a sandbox Kaiden created after the read began is not reported as deleted, because the absence belongs to a listing older than the sandbox. That order only excuses that read; a later successful read that still lacks the sandbox reports it as lost, so a deleted sandbox cannot leave its entry behind.
- They exist because `OpenShellCLI.sandbox.list` is a one-shot call the caller triggers: it rejects while the gateway cannot be read, fires nothing when the set changes, and knows nothing about the sandboxes Kaiden itself creates. A consumer that keeps SSH entries in sync needs the opposite of each of those.

### 3.2 Create request

```ts
// renderer-facing `packages/api`, not `@openkaiden/api`
export interface AgentSandboxCreateOptions {
  // ...existing members

  /** Whether the sandbox is created with remote access. Defaults to `false`: no remote access. */
  remoteAccess?: boolean;

  /** Ids of the registered filesystem presets to apply. Defaults to none: the sandbox keeps the gateway's default policy. */
  filesystemPresets?: string[];
}
```

The option lives beside `hostPresets` (ids of registered presets), so both name their list after the thing it selects. Both new fields are sent over `agent-sandbox:create` and are independent: a sandbox can get presets without remote access, and remote access without presets.

## 4. Extension contracts

Core resolves and enforces `extensionDependencies` as it already does; no extension in this feature uses it, so a sandbox can get presets without any SSH entry.

The CLI Kaiden ships is defined by `OPENSHELL_DOWNLOAD` in `extensions/openshell/src/openshell-download.ts` (`darwin-arm64`, `linux-x64`, `linux-arm64`; no `win32` client; `OPENSHELL_WINDOWS_GATEWAY_DOWNLOAD` only carries the gateway binary), which is where R9's packaging statement comes from.

SSH Host registers the provider, builds every entry from the parameters and uses the workspace scope Kaiden creates sandboxes in. That scope is a constant (`default`) tied to the `default`-only limitation: when other workspaces are supported, `OpenShellSandboxParams` carries the scope and the entry is built from it, not from a hardcoded value. It writes the OpenShell executable as `CliToolInfo.path` resolves it, including when it came from `PATH`, quotes that path as-is, and rewrites the entries that point at a previous executable on `cli.onDidChange` and once on activation (R10).

ADE Support registers its filesystem presets and adds nothing else.

The OpenShell extension owns the default policy described in 2.2 and registers it at activation, next to the version pins it belongs to. That widens the extension's responsibility beyond the CLI, which this specification flags for maintainer review.

## 5. Compatibility and verification

- Additive only: new optional members, the discovery snapshots and change events in 3.1, the two registrations and the policy-template registration in 1. No existing member changes: `CliToolInfo` (renderer-facing `packages/api` copy included), `updateVersion`, `OpenShellGateway`, `onDidRegisterGateway` and `onDidUnregisterGateway` stay as they are, and the SSH Host entry only reads `CliToolInfo.path` (4). `engines.kaiden` is bumped only if the minimum supported version changes.
- Required unit tests: provider registration (several providers, duplicate pair rejected, selection by pair, disposal); policy-template registration (a second registration rejected, the template exposed to every gateway, disposal) and its mapping to the create-time policy; preset registration (duplicate id, empty name, no paths, invalid paths rejected, disposal, listing with the registering extension); the create path sending no policy without a selection and the registered default with one; the network update keeping the selected paths; state mapping; provider rejection surfaced and action kept; unknown id failure; the `enable` call after a successful create (skipped when the create fails or the provider is unavailable, errors surfaced); the discovery snapshots staying `undefined` until the first successful read, then covering that read; change events firing only on change with the expected `added`/`removed` entries; wizard/details gating.
