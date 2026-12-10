# Remote access support — Requirements

## 1. Overview

Kaiden runs OpenShell sandboxes; people reach them from host tools: a terminal, Visual Studio Code, an agentic development environment (ADE). Kaiden does not implement remote access itself: extensions provide it.

Extensions advertise one of two independent capabilities: `remote-access` for a way into the sandbox, and `sandbox-policy-contributor` for filesystem access that processes inside the sandbox need.

| Extension           | Depends on          | Advertises                   | Contributes                                      |
| ------------------- | ------------------- | ---------------------------- | ------------------------------------------------ |
| SSH Host            | —                   | `remote-access`              | SSH host entries in the user's SSH configuration |
| Generic ADE Support | SSH Host            | `sandbox-policy-contributor` | read-write `/dev/pts` in the sandbox policy      |
| Visual Studio Code  | Generic ADE Support | `sandbox-policy-contributor` | read-write `/dev/ptmx` in the sandbox policy     |

The two capabilities are separate on purpose: a filesystem grant is a sandbox policy concern, and Kaiden applies it without knowing what the connection is. Generic ADE Support and Visual Studio Code depend on SSH Host because the tools they enable reach the sandbox over SSH. That dependency is about having a way in, not about policy: a grant is applied when the sandbox is created, while access can be granted then, later from the sandbox details, or by a client Kaiden does not manage. Neither implies the other.

Kaiden owns the UI: one **Enable remote access** checkbox in the creation wizard and one remote access section in the sandbox details. The checkbox appears only while a remote-access provider is available; checking it lets the provider register the sandbox. Policy grants are a separate concern, chosen on the wizard's File System step (R6).

Interactive SSH needs no grant: OpenShell allocates the session PTY outside the sandbox. The grants serve processes inside the sandbox, such as VS Code Server, that allocate their own.

Out of scope: SSH servers or SSH configuration inside the sandbox, SSH clients that do not read the user's OpenSSH configuration, OpenShell versions other than the one Kaiden ships, and workspaces other than `default`.

## 2. Composition

Extensions depend on each other through their manifest, which Kaiden already enforces: an extension activates only when its dependencies are active. Remote access therefore always includes SSH, and the ADE grants stack on top of it.

When a sandbox is created, Kaiden applies the policy grants selected on the File System step once the sandbox is ready, alongside the network policy it already applies, and then, only when the checkbox was ticked, lets the remote-access provider register the sandbox. With SSH Host alone the sandbox gets an SSH entry and no grant; installing an ADE extension adds its grant to the list the user can select. Grants can only be applied at creation, so selecting them means "make this sandbox usable by my development tools".

## 3. Requirements

### 3.1 Capability and UI

- **R1** — Kaiden shows the wizard checkbox only while an installed, enabled extension advertises `remote-access` and can act (R9); it shows the details section only while such an extension is installed and enabled. With no remote-access provider, Kaiden reads and writes no SSH configuration.
- **R2** — The wizard shows one **Enable remote access** checkbox, not one per extension, naming no provider and showing no icon. It starts unchecked, including on "Use all defaults and create sandbox", and no setting changes that. Its description says that an SSH host entry will be written.
- **R3** — The details show one **Remote access** section while a remote-access provider is active. Providers supply the state and perform the operations; Kaiden owns the label, layout and placement. The section shows the connection string with a one-action copy when enabled, an explicit "not enabled" state otherwise, and exactly one action at a time: **Enable remote access** when not enabled or in error, **Disable remote access** when enabled. A sandbox whose CLI is not resolvable offers no enable action (R9) but still offers **Disable remote access** when it is enabled, so an existing entry can be removed. The state is read live. Enabling from the details writes or repairs the SSH entry only; it never changes the sandbox policy.
- **R4** — An extension that cannot activate contributes no grants, no state and no action, and Kaiden reports the missing dependency as it does for any extension. Disabling SSH Host therefore disables the ADE providers too.

### 3.2 Policy grants

- **R5** — Grants are contributed through `sandbox-policy-contributor`, independently of the `remote-access` capability: a contributor declares the sandbox policy it needs — filesystem access today, as read-write and read-only paths — and never declares a connection, SSH or UI. A contributor never reads or edits the sandbox policy; core merges the declared requirements and is the only one applying them. Kaiden validates every path (absolute, non-empty, deduplicated) and widens OpenShell's default policy with the selected grants. Grants are additive: none can remove, weaken or redefine a default path or another extension's grant, and none can change the sandbox user, the process identity or the policy version. An invalid grant is refused with an error naming the extension and the offending field.
- **R6** — The File System step lists the active contributions with their label, description and paths, and lets the user select which grants apply. Nothing is selected by default, so a sandbox created without touching the list keeps OpenShell's default filesystem policy, exactly as if no extension were installed; the configured network policy still applies. Remote access does not affect the selection: the selected grants are applied whether or not an SSH entry is written.
- **R7** — Grants are create-time only. Kaiden must not offer to add, change or remove them on an existing sandbox, and must not recreate a sandbox to gain them. The File System step states that the selected grants last for the sandbox's lifetime, cannot be revoked, and are readable, or readable and writable as declared, by every process in the sandbox running as the sandbox user.
- **R8** — Plain SSH must never warn about missing grants: interactive SSH does not need them, and a missing grant must never be described as breaking `ssh`.

### 3.3 SSH Host extension

- **R9** — SSH host support is an installable extension. When it is absent or disabled, Kaiden writes no SSH configuration. It needs a usable OpenShell CLI: Kaiden provides one on macOS and Linux; on Windows it is the native CLI that ships with Kaiden's Windows build, pinned to the same OpenShell release as the gateway, and a CLI installed inside WSL 2 cannot be used. With no CLI, no entry is written and remote access cannot be enabled, but existing entries are still shown.
- **R10** — Remote access is per sandbox. Installing or enabling the extension registers no existing sandbox and changes no policy, and creating a sandbox without remote access writes nothing. On activation the extension only touches entries it already owns: stale ones are removed, outdated ones rewritten. When the OpenShell CLI Kaiden resolves changes, entries pointing at the old executable are rewritten as well.
- **R11** — When a sandbox is created with remote access enabled, the extension writes exactly one SSH host entry for it; from the details, the user can enable and disable it for any sandbox, including one created outside Kaiden. Neither path may restart, recreate or modify the sandbox.
- **R12** — The entry makes the sandbox reachable with `ssh <alias>`, where the alias is `openshell-<sandbox>.default` on the gateway named `openshell` and `openshell-<sandbox>+<gateway>.default` elsewhere. The suffix after the last dot is the workspace scope Kaiden passed, `default` today, and the entry hands the same values to the CLI: `--gateway-name <gateway> --name <sandbox> --workspace <workspace>`. A sandbox is identified by gateway, workspace and sandbox together, so the same name in another workspace is a different entry with a different alias. Sandbox names contain only lowercase letters, digits and hyphens, and gateway names only lowercase letters, digits, dots, dashes and underscores, so `+` never appears in a name and the workspace scope, `default` today, remains the suffix after the last dot. Kaiden validates both names before using them, and an externally created sandbox whose name or gateway does not fit is refused with the reason instead of being written, so the alias scheme cannot be broken. Names appear verbatim, aliases are stable and usable as-is, and re-registering updates the entry in place instead of adding a second one. An entry carries no token or secret, because the CLI it invokes mints a fresh session.
- **R13** — All entries live in a dedicated managed file, included once from the top of the user's SSH configuration. Beyond that line the extension must not modify the user's configuration or entries in other files, and must preserve it across uninstalls so SSH to unrelated hosts keeps working. Re-enabling adopts the remaining entries.
- **R14** — The details show the alias when the entry exists and is in effect, with a one-action copy. "Not enabled" is shown only when the configuration was readable and has no entry; an unreadable configuration, or an entry that is not in effect, is an error state, never "not enabled".
- **R15** — Entries are removed when their sandbox or gateway is deleted or disappears, and on activation or refresh when the sandbox no longer exists on a known gateway. Nothing is removed because a sandbox list could not be read. Cleanup failures are reported and never block sandbox or gateway operations.
- **R16** — Registration and cleanup failures are reported to the user, naming the sandbox or gateway and the cause, and never fail sandbox creation, deletion or gateway operations. Configurations written by earlier builds must be adopted on activation, not duplicated.

### 3.4 Generic ADE Support extension

- **R17** — Generic ADE Support depends on SSH Host so the ADE has a way to connect, and advertises `sandbox-policy-contributor`. It contributes exactly one grant, read-write `/dev/pts`, for ADEs that allocate PTYs inside the sandbox. It advertises no `remote-access`, contributes no SSH configuration and has no UI of its own.

### 3.5 Visual Studio Code extension

- **R18** — The Visual Studio Code extension depends on Generic ADE Support, which brings SSH Host, and advertises `sandbox-policy-contributor`. It contributes exactly one grant, read-write `/dev/ptmx`. It advertises no `remote-access`, contributes no SSH configuration and has no UI of its own.

## 4. Acceptance criteria

**AC1 — No remote-access provider**
The wizard shows no checkbox, the details show no section, no SSH configuration is read or written, and the filesystem policy follows the File System selection (none by default), whatever policy contributors are installed.

**AC2 — SSH Host only**
With the checkbox ticked, the sandbox gets one entry, `ssh -tt <alias> tty` succeeds, and the filesystem policy is unchanged.
With it unticked, no entry is written and the details say "not enabled"; enabling from the details writes the entry, disabling removes it.

**AC3 — With Generic ADE Support**
A sandbox created with the Generic ADE grant selected gets no entry, and a process in the sandbox can allocate a PTY (`forkpty`, `script`); its filesystem policy differs from AC1 only by read-write `/dev/pts`. Ticking the checkbox as well writes an entry and `ssh` works.

**AC4 — With Visual Studio Code**
A sandbox created with the ADE and Visual Studio Code grants selected has a filesystem policy granting read-write `/dev/pts` and `/dev/ptmx`. Ticking the checkbox as well writes an entry.

**AC5 — Remote access off**
With every provider installed, the grants selected in the File System step are still applied and no entry is written; enabling from the details writes the entry and leaves the filesystem policy unchanged.

**AC6 — Dependencies**
With SSH Host disabled or uninstalled, the ADE providers do not activate, so their grants are not listed, no checkbox or section is shown, and new sandboxes keep the default filesystem policy. With Visual Studio Code uninstalled, SSH Host and Generic ADE Support keep working.

**AC9 — Policy selection**
With no contributor listed, the File System step shows no policy block. With two contributors, nothing is selected by default; selecting one applies only its paths, and selecting both merges them. A selection naming a contributor that is no longer registered fails the creation.

**AC7 — Details state**
The alias is shown and copyable, and exactly one action is offered: **Enable remote access** when not enabled, **Disable remote access** when enabled. When no CLI can be resolved, **Enable** is not offered (R9) but **Disable** still is when the entry exists. The state follows changes: a deleted managed file or a removed `Include` shows an error, and registering again restores both.

**AC8 — Aliases, cleanup and hygiene**
Two sandboxes with the same name on different gateways get different aliases, and re-registering one leaves a single entry. The generated block passes the gateway, workspace and sandbox Kaiden supplied, and its alias ends with that workspace. Deleted sandboxes and gateways lose their entries; a gateway whose sandbox list cannot be read loses none. The user's configuration keeps exactly one `Include` line at the top, and SSH to unrelated hosts keeps working throughout, including after uninstall.

## 5. Known limitations

- In-sandbox PTY allocation is a sandbox-lifetime risk acceptance: the grant cannot be revoked, a single uid and terminal namespace are shared, and every process in the sandbox can read and write the terminals it creates.
- Grants are create-time only; a sandbox created without them must be recreated, which this feature does not offer.
- Kaiden manages only its own file. Entries written by the OpenShell CLI or by hand elsewhere are not detected or adopted; a block the user places before the `Include` shadows Kaiden's entry.
- The granted paths are verified for the images Kaiden ships; a custom image with a different `/dev` layout is not covered.
- Windows support is best-effort: that CLI is a Kaiden build of upstream source rather than an upstream release, and it carries no more support than the rest of the Windows package.
- A dependent extension cannot activate without its dependency: uninstalling SSH Host also removes the ADE grants from new sandboxes.
- Only one remote-access provider can be registered at a time: the wizard shows one checkbox and the details one section, so per-connection UI is future work.
- The Visual Studio Code extension ships no vendor icon until the official asset and its trademark clearance are settled.
