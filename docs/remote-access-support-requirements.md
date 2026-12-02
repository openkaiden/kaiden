# Remote access support — Requirements

## 1. Overview

Kaiden runs OpenShell sandboxes; people reach them from host tools: a terminal, Visual Studio Code, an agentic development environment (ADE). Kaiden does not implement remote access itself: extensions provide it.

Extensions advertise one of two independent capabilities: `remote-access` for a way into the sandbox, and `sandbox-policy-contributor` for paths that processes inside the sandbox need.

| Extension           | Depends on          | Advertises                   | Contributes                                      |
| ------------------- | ------------------- | ---------------------------- | ------------------------------------------------ |
| SSH Host            | —                   | `remote-access`              | SSH host entries in the user's SSH configuration |
| Generic ADE Support | SSH Host            | `sandbox-policy-contributor` | read-write `/dev/pts` in the sandbox policy      |
| Visual Studio Code  | Generic ADE Support | `sandbox-policy-contributor` | read-write `/dev/ptmx` in the sandbox policy     |

The two capabilities are separate on purpose: a read-write path is a sandbox policy concern, and Kaiden applies it without knowing what the connection is.

Kaiden owns the UI: one **Enable remote access** checkbox in the creation wizard and one remote access section in the sandbox details. The checkbox appears only while a remote-access provider is available, and ticking it lets that provider register the sandbox. Policy contributions do not depend on it: core collects them from every active extension and applies them to the policy it sends, and a future UI will let users choose among them.

Interactive SSH needs no grant: OpenShell allocates the session PTY outside the sandbox. The grants serve processes inside the sandbox, such as VS Code Server, that allocate their own.

Out of scope: SSH servers or SSH configuration inside the sandbox, SSH clients that do not read the user's OpenSSH configuration, OpenShell versions other than the one Kaiden ships, and workspaces other than `default`.

## 2. Composition

Extensions depend on each other with the extension manifest's `extensionDependencies`, which Kaiden already enforces: an extension activates only when its dependencies are active. Remote access therefore always includes SSH, and the ADE grants stack on top of it.

Kaiden merges the contributions of every active policy contributor into the policy it sends at creation, whether or not remote access is enabled, and then, if it is, lets the remote-access provider register the sandbox once it exists. With SSH Host alone the sandbox gets an SSH entry and no policy; installing an ADE extension widens the policy of every sandbox Kaiden creates. Grants can only be applied at creation, and choosing among them is future work.

## 3. Requirements

### 3.1 Capability and UI

- **R1** — Kaiden shows the wizard checkbox only while an installed, enabled extension advertises `remote-access` and can act (R9); it shows the details section only while such an extension is installed and enabled. With no remote-access provider, Kaiden shows no remote access UI and reads and writes no SSH configuration.
- **R2** — The wizard shows one **Enable remote access** checkbox, not one per extension, naming no provider and showing no icon. It starts unchecked, including on "Use all defaults and create sandbox", and no setting changes that. Its description says that an SSH host entry will be written for the sandbox.
- **R3** — The details show one **Remote access** section while a remote-access provider is active. Providers supply the state and perform the operations; Kaiden owns the label, layout and placement. The section shows the connection string with a one-action copy when enabled, an explicit "not enabled" state otherwise, and exactly one action at a time: **Enable remote access** when not enabled or in error, **Disable remote access** when enabled. The state is read live. Enabling from the details writes or repairs the SSH entry only; it never changes the sandbox policy.
- **R4** — An extension that cannot activate contributes no grants, no state and no action, and Kaiden reports the missing dependency as it does for any extension. Disabling SSH Host therefore disables the ADE providers too.

### 3.2 Policy grants

- **R5** — Policy contributions are collected from every installed, enabled extension that advertises `sandbox-policy-contributor`, independently of `remote-access`: a contributor declares absolute, read-write sandbox paths and nothing else, and a remote-access provider never declares one. Kaiden validates every path (absolute, non-empty, deduplicated) and applies the merged set on top of OpenShell's default policy. Grants are additive: none can remove, weaken or redefine a default path or another extension's grant. An invalid grant is refused with an error naming the extension and the path.
- **R6** — Contributions apply to every sandbox Kaiden creates while their extension is active, whether or not remote access is enabled; with no active contributor, no policy is sent and the sandbox keeps OpenShell's default. Letting users choose which contributions apply is future work, out of scope here.
- **R7** — Grants are create-time only. Kaiden must not offer to add, change or remove them on an existing sandbox, and must not recreate a sandbox to gain them. They last for the sandbox's lifetime, cannot be revoked, and are readable and writable by every process in the sandbox running as the sandbox user.
- **R8** — Plain SSH must never warn about missing grants: interactive SSH does not need them. Only a client that needs a grant may report it, naming itself and reading the sandbox's effective policy. A missing grant must never be described as breaking `ssh`.

### 3.3 SSH Host extension

- **R9** — SSH host support is an installable extension. When it is absent or disabled, Kaiden writes no SSH configuration. It needs a usable OpenShell CLI: Kaiden provides one on macOS and Linux; on Windows the user installs it and either configures its path or exposes it on `PATH`. With no CLI, no entry is written and remote access cannot be enabled, but existing entries are still shown.
- **R10** — Remote access is per sandbox. Installing or enabling the extension registers no existing sandbox and changes no policy, and creating a sandbox without remote access writes nothing. On activation the extension only touches entries it already owns: stale ones are removed, outdated ones rewritten.
- **R11** — When a sandbox is created with remote access enabled, the extension writes exactly one SSH host entry for it; from the details, the user can enable and disable it for any sandbox, including one created outside Kaiden. Neither path may restart, recreate or modify the sandbox.
- **R12** — The entry makes the sandbox reachable with `ssh <alias>`, where the alias is `openshell-<sandbox>.default` on the gateway named `openshell` and `openshell-<sandbox>+<gateway>.default` elsewhere. Names appear verbatim, aliases are stable and usable as-is, and re-registering updates the entry in place instead of adding a second one. An entry carries no token or secret, because the CLI it invokes mints a fresh session.
- **R13** — All entries live in a dedicated managed file, included once from the top of the user's SSH configuration. Beyond that line the extension must not modify the user's configuration or entries in other files, and must preserve it across uninstalls so SSH to unrelated hosts keeps working. Re-enabling adopts the remaining entries.
- **R14** — The details show the alias when the entry exists and is in effect, with a one-action copy. "Not enabled" is shown only when the configuration was readable and has no entry; an unreadable configuration, or an entry that is not in effect, is an error state, never "not enabled".
- **R15** — Entries are removed when their sandbox or gateway is deleted or disappears, and on activation or refresh when the sandbox no longer exists on a known gateway. Nothing is removed because a sandbox list could not be read. Cleanup failures are reported and never block sandbox or gateway operations.
- **R16** — Registration and cleanup failures are reported to the user, naming the sandbox or gateway and the cause, and never fail sandbox creation, deletion or gateway operations. Configurations written by earlier builds must be adopted on activation, not duplicated.

### 3.4 Generic ADE Support extension

- **R17** — Generic ADE Support depends on SSH Host and advertises `sandbox-policy-contributor`. It contributes exactly one grant, read-write `/dev/pts`, for ADEs that allocate PTYs inside the sandbox. It advertises no `remote-access`, contributes no SSH configuration and has no UI of its own.

### 3.5 Visual Studio Code extension

- **R18** — The Visual Studio Code extension depends on Generic ADE Support and advertises `sandbox-policy-contributor`. It contributes exactly one grant, read-write `/dev/ptmx`, and ships the Visual Studio Code logo as its extension icon. It advertises no `remote-access`, contributes no SSH configuration and has no UI of its own.

## 4. Acceptance criteria

**AC1 — Nothing installed**
The wizard shows no checkbox, the details show no section, no SSH configuration is read or written, and every sandbox keeps the default policy.

**AC2 — SSH Host only**
With the checkbox ticked, the sandbox gets one entry, `ssh -tt <alias> tty` succeeds, and the policy is unchanged.
With it unticked, no entry is written and the details say "not enabled"; enabling from the details writes the entry, disabling removes it.

**AC3 — With Generic ADE Support**
Every sandbox Kaiden creates gets read-write `/dev/pts` in its policy, whether or not the checkbox is ticked. With it ticked, the sandbox also gets an SSH entry, `ssh` works, and a process in the sandbox can allocate a PTY (`forkpty`, `script`).

**AC4 — With Visual Studio Code**
Every sandbox Kaiden creates gets read-write `/dev/pts` and `/dev/ptmx` in its policy; with the checkbox ticked it also gets an SSH entry.

**AC5 — Remote access off**
With every extension installed and the checkbox unticked, the sandbox still gets the contributors' paths, no entry is written, and the details say "not enabled"; enabling from the details writes the entry and leaves the policy unchanged.

**AC6 — Dependencies**
With SSH Host disabled or uninstalled, the ADE providers do not activate, no checkbox or section is shown, and new sandboxes keep the default policy. With Visual Studio Code uninstalled, SSH Host and Generic ADE Support keep working.

**AC7 — Details state**
The alias is shown and copyable, exactly one action is offered at a time, and the state follows changes: a deleted managed file or a removed `Include` shows an error, and registering again restores both.

**AC8 — Aliases, cleanup and hygiene**
Two sandboxes with the same name on different gateways get different aliases, and re-registering one leaves a single entry. Deleted sandboxes and gateways lose their entries; a gateway whose sandbox list cannot be read loses none. The user's configuration keeps exactly one `Include` line at the top, and SSH to unrelated hosts keeps working throughout, including after uninstall.

## 5. Known limitations

- In-sandbox PTY allocation is a sandbox-lifetime risk acceptance: the grant cannot be revoked, a single uid and terminal namespace are shared, and every process in the sandbox can read and write the terminals it creates.
- Grants are create-time only; a sandbox created without them must be recreated, which this feature does not offer.
- Users cannot yet choose which policy contributions apply: any active contributor widens the policy of every new sandbox, and a future UI will let them be selected.
- Kaiden manages only its own file. Entries written by the OpenShell CLI or by hand elsewhere are not detected or adopted; a block the user places before the `Include` shadows Kaiden's entry.
- The granted paths are verified for the images Kaiden ships; a custom image with a different `/dev` layout is not covered.
- On Windows the user supplies the OpenShell CLI, so its version is out of Kaiden's control.
- A dependent extension cannot activate without its dependency: uninstalling SSH Host also removes the ADE grants from new sandboxes.
