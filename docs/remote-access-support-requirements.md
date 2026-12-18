# Remote access support — Requirements

## 1. Overview

Kaiden runs OpenShell sandboxes; people reach them from host tools: a terminal, Visual Studio Code, an agentic development environment. Kaiden does not implement remote access itself: extensions provide it.

Extensions provide one of two independent capabilities: a remote access provider for a way into the sandbox, and **filesystem presets** for paths that processes inside the sandbox need. Neither capability implies the other.

| Extension   | Provides                         | Contributes                                      |
| ----------- | -------------------------------- | ------------------------------------------------ |
| SSH Host    | a remote access provider         | SSH host entries in the user's SSH configuration |
| ADE Support | filesystem presets for dev tools | read-write `/dev/pts` and `/dev/ptmx`            |

The two capabilities are separate on purpose: a preset is a filesystem concern, and Kaiden applies it without knowing what the connection is. The extensions do not depend on each other: a sandbox can get presets without any SSH entry. The recommended set is ADE Support for the presets, SSH Host for the access, and a selection of the presets each sandbox actually needs.

The extensions are published in Kaiden's extension registry. Kaiden neither bundles them nor installs them automatically, and the documentation recommends installing them together because the presets are only useful to a tool that can reach the sandbox. Remote access can be enabled at creation, later from the details, or by a client Kaiden does not manage.

Kaiden owns the UI: one **Enable remote access** checkbox in the creation wizard and one remote access section in the sandbox details. The checkbox appears only while the provider is registered and reports that it can act; checking it lets the provider register the sandbox. Filesystem presets are chosen on the wizard's File System step (R6).

Interactive SSH needs no preset: AC2 verifies `ssh -tt <alias> tty` with no preset selected. The presets serve processes inside the sandbox, such as VS Code Server, that allocate their own pseudo-terminals, which AC3 and AC4 verify.

Out of scope: SSH servers or SSH configuration inside the sandbox, SSH clients that do not read the user's OpenSSH configuration, OpenShell gateway releases other than the ones Kaiden pins (the API requirements define the pinned ones), and workspaces other than `default`.

## 2. Composition

When a sandbox is created, Kaiden applies the presets selected on the File System step to the policy the sandbox is created with, because the filesystem policy cannot change once the sandbox exists. With nothing selected, Kaiden sends no policy and the sandbox keeps the gateway's default. Then, only when the checkbox was ticked, Kaiden lets the registered provider register the sandbox. With SSH Host alone the sandbox gets an SSH entry and no preset; installing ADE Support adds its presets to the list the user can select. Selecting presets means "make this sandbox usable by my development tools".

## 3. Requirements

### 3.1 Capability and UI

- **R1** — Kaiden shows the wizard checkbox only while a remote access provider is registered and reports that it can act; it shows the details section while a provider is registered. One provider is shown for now even when several are installed. With no provider registered, Kaiden shows neither, calls no provider, and nothing is written to the user's SSH configuration because no provider is there to write it (R9).
- **R2** — The wizard shows one **Enable remote access** checkbox, not one per extension, naming no provider and showing no icon. It starts unchecked, including on "Use all defaults and create sandbox", and no setting changes that. Its description is provider-agnostic: it says a way into the sandbox will be set up and shows the provider's own description, without naming the provider.
- **R3** — The details show one **Remote access** section while a provider is registered. The provider supplies the state and performs the operations; Kaiden owns the label, layout and placement. The section shows the connection when enabled — copyable as `ssh <host>` for an SSH connection, and the action to open it in the terminal or Visual Studio Code — an explicit "not enabled" state otherwise, and exactly one action at a time: **Enable remote access** when not enabled or in error, **Disable remote access** when enabled. When the provider reports that it cannot act, the section offers no enable action and shows the reason it gave, when it gave one (R9 describes the SSH Host CLI case); it still offers **Disable remote access** when remote access is enabled, so an existing entry can be removed. The state is read live. Enabling from the details writes or repairs remote access only; it never changes the sandbox policy.
- **R4** — An extension that cannot activate contributes no state and no presets. Disabling or uninstalling SSH Host makes Kaiden stop showing and managing remote access and writes no new entry; entries already written stay in effect and keep working with `ssh <alias>` until something removes them (R13). It does not remove the ADE Support presets, which ADE Support registers itself.

### 3.2 Filesystem presets

- **R5** — A preset is registered by an extension at activation, independently of the remote access capability: it declares a named set of paths the sandbox needs — read-write and read-only — and never declares a connection, SSH or UI. A preset never reads or edits the sandbox policy; core collects the registrations and is the only one applying them. Kaiden validates every path as external input — absolute, normalised, no `..` segment, no control characters, bounded length, `/` refused, no write access to `/proc` or `/sys`, deduplicated — and only widens the default policy with the selected paths. Presets are additive: none can remove, weaken or redefine a default path or another extension's preset, and none can change the sandbox user, the process identity or the policy version. An invalid preset is rejected with an error naming the preset and the offending field.
- **R6** — The File System step lists the registered presets with their name, description, paths and the extension that registered each one, and lets the user select which ones apply. Nothing is selected by default, so a sandbox created without touching the list gets the gateway's default policy, exactly as if no extension were installed; the configured network policy still applies. The default policy Kaiden widens comes from the OpenShell extension, which owns it and hands it to Kaiden through the extension API; it is the same for every gateway. The extension now owns policy data as well as the CLI, which is flagged for maintainer review. Remote access does not affect the selection: the selected presets are applied whether or not an SSH entry is written.
- **R7** — Presets are create-time only. Kaiden must not offer to add, change or remove them on an existing sandbox, and must not recreate a sandbox to gain them. The File System step states that the selected presets last for the sandbox's lifetime, cannot be revoked, and are readable, or readable and writable as declared, by every process in the sandbox running as the sandbox user.
- **R8** — Plain SSH must never warn about missing presets: interactive SSH does not need them, and a missing preset must never be described as breaking `ssh`.

### 3.3 SSH Host extension

- **R9** — SSH host support is an installable extension. When it is absent or disabled, Kaiden writes no SSH configuration. It needs an OpenShell CLI Kaiden can resolve: Kaiden ships one on Apple silicon and on Linux (x64 and arm64), and ships none on Windows today, so remote access there needs a CLI installed separately; a CLI installed inside WSL 2 cannot be used. With no CLI, no entry is written and remote access cannot be enabled, but existing entries are still shown.
- **R10** — Remote access is per sandbox. Installing or enabling the extension registers no existing sandbox and changes no policy, and creating a sandbox without remote access writes nothing. On activation the extension only touches entries it already owns: stale ones are removed, outdated ones rewritten. When the OpenShell CLI Kaiden resolves changes, entries pointing at the old executable are rewritten as well.
- **R11** — When a sandbox is created with remote access enabled, the extension writes exactly one SSH host entry for it; from the details, the user can enable and disable it for any sandbox, including one created outside Kaiden. Neither path may restart, recreate or modify the sandbox.
- **R12** — The entry makes the sandbox reachable with `ssh <alias>`, where the alias is always `openshell-<sandbox>.<gateway>` and `<gateway>` is the gateway id the sandbox parameters carry (the name the gateway reports). One form, whatever the gateway. Sandbox names never contain a dot, so the alias splits at its first dot and a dotted gateway id is fine; two sandboxes with the same name on different gateways therefore never collide. The workspace scope is not part of the alias because only `default` is supported today. Kaiden validates both values before use, and refuses an externally created sandbox whose values do not fit instead of writing it. The alias contains no `+`, so a client that splits `ssh-remote+<host>` sees the whole alias as the host. Aliases are stable and usable as-is, re-registering updates the entry in place, and an entry carries no token or secret, because the CLI it invokes mints a fresh session. The alias shape and the single `Include` are user-facing guarantees, tested by AC8.
- **R13** — All entries live in a dedicated managed file, included once from the top of the user's SSH configuration. Beyond that line the extension must not modify the user's configuration or entries in other files. On uninstall the managed file and its `Include` line are left untouched, so SSH to unrelated hosts keeps working; Kaiden removes neither, and writing an entry again is the only path that puts a missing `Include` back. Re-enabling adopts the remaining entries.
- **R14** — The details show the connection when the entry exists and is in effect, copyable as R3 describes. "Not enabled" is shown when the configuration was readable and has no entry, including before Kaiden ever wrote one: no managed file and no `Include` line pointing at it is "not enabled". An unreadable configuration, a managed file or `Include` that is missing while the other is present, or an entry that is not in effect, is an error state, never "not enabled".
- **R15** — Entries are removed when their sandbox or gateway is deleted or disappears, and on activation or refresh when the sandbox no longer exists on a known gateway. Nothing is removed because a sandbox list could not be read. Cleanup failures are reported and never block sandbox or gateway operations.
- **R16** — Registration and cleanup failures are reported to the user, naming the sandbox or gateway and the cause, and never fail sandbox creation, deletion or gateway operations. Configurations written by earlier builds must be adopted on activation, not duplicated; entries an earlier build wrote move to the current managed file, and a block in the earlier file that Kaiden did not write keeps its `Include` reference, so no host becomes unreachable.

### 3.4 ADE Support extension

- **R17** — ADE Support is published alongside SSH Host and registers no remote access provider, contributes no SSH configuration and has no UI of its own. It registers exactly two presets for tools that allocate their own pseudo-terminals inside the sandbox: read-write `/dev/pts` for pseudo-terminal allocation and read-write `/dev/ptmx` for the multiplexer.

## 4. Acceptance criteria

**AC1 — No remote-access provider**
The wizard shows no checkbox, the details show no section, no SSH configuration is read or written, and the filesystem policy follows the File System selection (none by default), whatever presets are registered.

**AC2 — SSH Host only**
With the checkbox ticked, the sandbox gets one entry, `ssh -tt <alias> tty` succeeds, and the filesystem policy is unchanged.
With it unticked, no entry is written and the details say "not enabled"; enabling from the details writes the entry, disabling removes it.

**AC3 — ADE Support, PTY preset only**
A sandbox created with the `/dev/pts` preset selected and the remote-access checkbox unticked gets no entry, and a process in the sandbox can allocate a PTY (`forkpty`, `script`); its filesystem policy differs from AC1 only by read-write `/dev/pts`. Ticking the checkbox as well writes an entry and `ssh` works.

**AC4 — ADE Support, both presets**
A sandbox created with both presets selected has a filesystem policy that includes read-write `/dev/pts` and `/dev/ptmx`; a process can allocate a PTY and use the multiplexer. Ticking the checkbox as well writes an entry.

**AC5 — Remote access off**
With the provider registered and the presets selected in the File System step still applied, no entry is written; enabling from the details writes the entry and leaves the filesystem policy unchanged.

**AC6 — Extensions are independent**
With SSH Host disabled or uninstalled, ADE Support still activates and lists its presets, no checkbox or section is shown, and new sandboxes can still get the selected presets. With ADE Support uninstalled, SSH Host keeps working.

**AC7 — Details state**
The connection is shown and copyable, the terminal and Visual Studio Code actions open it, and exactly one action is offered: **Enable remote access** when not enabled or in error, **Disable remote access** when enabled. When the provider reports that it cannot act, **Enable** is not offered (R9) but **Disable** still is when the entry exists. The state follows changes: a deleted managed file or a removed `Include` shows an error, and enabling again restores both.

**AC8 — Aliases, cleanup and hygiene**
Two sandboxes with the same name on different gateways get different aliases, and re-registering one leaves a single entry. The generated block passes the gateway and sandbox Kaiden supplied, and its alias carries both with a single dot separator. Visual Studio Code opens the sandbox from the alias, including from its recent list and with the `vscode-remote://ssh-remote+<alias>/…` form, on macOS, Linux and Windows. Deleted sandboxes and gateways lose their entries; a gateway whose sandbox list cannot be read loses none. The user's configuration keeps exactly one `Include` line at the top, and SSH to unrelated hosts keeps working throughout, including after uninstall.

**AC9 — Preset selection**
With no preset registered, the File System step shows no presets block. With two presets, nothing is selected by default; selecting one applies only its paths, and selecting both merges them. A selection naming a preset that is no longer registered fails the creation.

**AC10 — Policy base with presets**
A sandbox created with a preset has the same effective policy, provider-composed rules included, as a sandbox created without one, plus the selected paths, on every gateway. The default Kaiden merges into equals OpenShell's built-in default policy of the gateway release Kaiden runs on that platform (`0.1.12` on macOS and Linux, `0.1.10` on Windows); the check runs per platform against a real gateway, not in a unit test.

## 5. Known limitations

- In-sandbox PTY allocation is a sandbox-lifetime risk acceptance: the preset cannot be revoked, a single uid and terminal namespace are shared, and every process in the sandbox can read and write the terminals it creates.
- Presets are create-time only; a sandbox created without them must be recreated, which this feature does not offer.
- Kaiden manages only its own file. Entries written by the OpenShell CLI or by hand elsewhere are not detected or adopted; a block the user places before the `Include` shadows Kaiden's entry.
- The declared paths are verified for the images Kaiden ships; a custom image with a different `/dev` layout is not covered.
- Windows support needs an OpenShell CLI Kaiden does not ship today; install it separately, outside WSL 2. It carries no more support than the rest of the Windows package.
- ADE Support is recommended, not required, with SSH Host: installing only ADE Support gives filesystem access to a sandbox the user may not be able to reach.
- Kaiden shows one remote access provider for now. Several can be registered without an API change; showing each of them is UI work.
- Kaiden uses one default policy for every gateway, the one OpenShell builds from `restrictive_default_policy()`. It is verified on the release Kaiden ships on macOS and Linux; the Windows gateway runs another pinned release (`0.1.10`) that has not been captured, so preset behaviour there is not yet proven. Per-release or per-driver defaults are not modelled; if OpenShell varies them, a later PR adds versioned defaults.
