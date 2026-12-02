# SSH Host Support — Requirements

## 1. Overview

Kaiden creates OpenShell sandboxes. Users who work with SSH-based tools (a terminal, an editor with remote support, a file transfer client) need to reach those sandboxes over SSH using their own SSH configuration. This document lists the requirements for an extension that provides that, without making SSH part of Kaiden itself.

Two separate concerns, chosen separately:

- **A managed host entry in the user's SSH configuration.** This is all that interactive SSH through OpenShell needs. OpenShell allocates the session PTY on the trusted side, outside the sandbox policy, so `ssh -tt` works against a sandbox under OpenShell's default policy — with no preset selected — and needs no filesystem grant (verified against v0.1.9).
- **An in-sandbox PTY-allocation preset.** Needed only when a process _inside_ the sandbox allocates its own PTY (`forkpty`/`openpty`, for example node-pty in VS Code Server's `ptyHost` or orca's `orcad`). It is not needed for interactive SSH, it is not implied by registration, and it widens the policy for every process in the sandbox.

A user may want either one without the other.

## 2. Terms

| Term                   | Meaning                                                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Sandbox                | An OpenShell workspace on a gateway, as listed by Kaiden.                                                                                       |
| Gateway                | An OpenShell gateway registered with Kaiden. At the OpenShell version Kaiden ships (v0.1.9), the upstream default gateway is named `openshell`. |
| Workspace              | OpenShell's scope inside a sandbox. Kaiden uses only `default`.                                                                                 |
| Managed file           | The single OpenSSH configuration file Kaiden owns, separate from the user's own file.                                                           |
| Managed entry          | A `Host` block in the managed file that tunnels to exactly one `(sandbox, gateway)` pair.                                                       |
| Alias                  | The `Host` name of a managed entry; the argument passed to `ssh`.                                                                               |
| User SSH configuration | `~/.ssh/config` on macOS and Linux, `%USERPROFILE%\.ssh\config` on Windows.                                                                     |
| Registered             | The sandbox has a managed entry and the managed file is in effect (included from the user's SSH configuration).                                 |
| `pty-alloc`            | The sandbox capability that lets processes inside the sandbox allocate PTYs. It is unrelated to registration.                                   |
| Wizard draft           | The state the create wizard edits and creates from, including the "Use all defaults and create sandbox" path.                                   |

## 3. Scope

In scope:

- An installable extension that registers sandboxes as SSH hosts in the user's SSH configuration.
- Registration when a sandbox is created and from the sandbox details.
- Showing the registered alias in the sandbox details, with the actions to change it.
- Removing entries when sandboxes and gateways are deleted or disappear.
- A filesystem preset, next to the existing host-path options in the wizard, that lets processes inside a sandbox allocate their own PTYs.
- Settings that control whether the registration option and the filesystem preset are selected by default in the wizard.
- Windows clients, using an OpenShell CLI the user installs and makes resolvable there (R1).

Out of scope:

- SSH servers or SSH configuration inside the sandbox image.
- SSH backends other than OpenShell.
- Bundling, installing or upgrading the OpenShell CLI on Windows: the user provides it.
- SSH clients that do not read the user's OpenSSH configuration or that run `ProxyCommand` through a POSIX shell (R6 covers the system OpenSSH client on each platform).
- Adopting or modifying SSH entries that are not in the managed file (R23); Kaiden reads the user's configuration only to place and verify its single `Include`.
- Workspaces other than `default`.
- A dedicated management page for all SSH hosts: the sandbox details carry both the status and the actions.
- Changing OpenShell's default policy for every sandbox.

## 4. Requirements

### 4.1 Extension

- **R1** — SSH host support must be an installable extension. When it is not installed, disabled or uninstalled, Kaiden must not create, read, modify or remove any SSH configuration, and the sandbox details must not show an SSH host field. The feature needs a usable OpenShell CLI: on macOS and Linux Kaiden provides one; on Windows the user installs the CLI they want and points Kaiden at it with the `openshell.binary.path` setting, or exposes it on `PATH`. A configured path is used as-is and takes precedence over `PATH`, so an installation outside `PATH` is fully supported. When no CLI is resolvable — nothing configured that runs, and nothing on `PATH` — the extension must not offer registration and must not write any SSH configuration.
- **R2** — Registration must be a per-sandbox choice. Installing or enabling the extension must not register any existing sandbox and must not change any sandbox's filesystem policy; with both settings at their defaults (R27, R28), creating a sandbox must not write an entry. The only writes allowed on install or enable are to entries Kaiden already owns: removing stale ones (R21), rewriting them to match the current executable (R6) or entry format (R7), and, when an earlier build kept its managed file elsewhere, moving those entries into the managed file and repointing the `Include` to it (R23).

### 4.2 Registration

- **R3** — In the sandbox creation wizard, the extension must offer a "Register as SSH Host" option for the sandbox being created, and only when registration is possible (R1). The option must start selected only when the setting in R27 is on, on every path that creates from the wizard draft, including "Use all defaults and create sandbox". Selecting it must never select the PTY preset (R12).
- **R4** — In the sandbox details view, the user must be able to enable and to disable registration for an existing sandbox, including one created outside Kaiden. Exactly one action must be offered at a time: "Register as SSH Host" when the sandbox is not registered or the state is an error (R18) and registration is possible (R1), "Remove SSH Host" when it is registered. Neither action may restart, recreate or modify the sandbox (R10).
- **R5** — Enabling registration must add exactly one managed entry that makes the sandbox reachable with `ssh <alias>`. Kaiden renders the block itself (R9). It must contain exactly the directives `openshell sandbox ssh-config` emits at v0.1.9, with only the `Host` value and the `ProxyCommand` executable set by Kaiden (R6, R7); the workspace is `default`, the only workspace Kaiden supports:

  ```
  Host <alias>
      User sandbox
      StrictHostKeyChecking no
      UserKnownHostsFile /dev/null
      GlobalKnownHostsFile /dev/null
      LogLevel ERROR
      ServerAliveInterval 15
      ServerAliveCountMax 3
      ProxyCommand <executable> ssh-proxy --gateway-name <gateway> --name <sandbox> --workspace default
  ```

  The entry must carry no token or other secret: `ssh-proxy` mints a fresh session on every invocation (R26).

- **R6** — The `ProxyCommand` executable must be the OpenShell CLI Kaiden is using: the absolute path of the bundled binary (macOS, Linux) or of a user-configured binary, quoted for the platform so a path with spaces works. On macOS and Linux that is POSIX shell quoting; on Windows it is double quotes, because Win32-OpenSSH passes `ProxyCommand` to the process without a shell, so backslashes are literal and nothing is expanded. A path that cannot be represented that way (a `"` in a Windows path, a line break) must be refused with an error naming it and nothing written. The executable is bare `openshell` when the CLI was discovered on `PATH` (on Windows the client resolves it to `openshell.exe`). When Kaiden's OpenShell CLI changes (a different binary or path), Kaiden must rewrite the managed entries that point at the old executable — when the change happens and once on activation — so no entry points at a binary that no longer exists.
- **R7** — The alias must be `openshell-<sandbox>.default` when the gateway is named exactly `openshell`, and `openshell-<sandbox>+<gateway>.default` on every other gateway. Sandbox and gateway names must appear verbatim: no escaping, encoding or truncation. `+` is the separator because it cannot occur in a valid name, and the gateway segment is optional, so `(x-y, z)`, `(x, y-z)`, `(foo, x)` and `(foo-x, openshell)` all get distinct aliases; R8's update-not-add therefore never overwrites a different sandbox. Names are accepted only when they match `^[A-Za-z0-9][A-Za-z0-9._-]*$`; a sandbox or gateway whose name does not must be refused with an error naming the value, and nothing may be written. The trailing `default` is the workspace. An alias must be stable for a given `(sandbox, gateway)` and usable verbatim as an `ssh` argument. Entries written under an older alias scheme or directive set must be rewritten in place on activation, never duplicated.
- **R8** — A managed entry must be identified by the `sandbox` and `gateway` values in its `ProxyCommand`, never by its `Host` line, and identity must be established from those values alone. Identification must not depend on how the executable is quoted, so entries remain readable across platforms and older builds. Registering a sandbox that already has an entry must update that entry in place, whatever alias it currently has, never add a second block. Registering must collapse duplicate blocks for the same pair into one. Registration and removal must only ever touch the managed file (R23).
- **R9** — The extension must generate and maintain the entries itself and must not use the OpenShell CLI to produce the SSH configuration.
- **R10** — Registration must not change the sandbox filesystem policy, and must not restart, recreate or modify the sandbox. Enabling or disabling registration must leave the sandbox exactly as it was.

### 4.3 PTY allocation (filesystem policy)

- **R11** — In the wizard's File System step, the extension must offer a filesystem preset that grants in-sandbox PTY allocation, in a block of its own next to the other filesystem options and not folded into the host-path options or mounts. Its description must state the exposure and the lifetime: processes in this sandbox can create terminals and read or write other terminals in this sandbox, and the grant cannot be revoked. Interactive SSH does not need it (section 1). Selecting it must never register the sandbox (R12).
- **R12** — The preset must start selected only when the setting in R28 is on, and R28 defaults to off. Selecting the preset must never enable registration, and selecting "Register as SSH Host" must never select the preset. The only other way it may become selected is automatically, on behalf of a wizard option that explicitly declares that it requires the capability:
  - the automatic selection must be visible: shown selected and attributed to the requiring option;
  - it must be removed when the requiring option is deselected, unless another selected option requires the same capability; manual selections are never removed;
  - a preset the user removes stays unselected until the requiring option is toggled again;
  - when no installed preset can grant a requirement, the wizard must say so.

  This extension contributes no option that declares such a requirement, so in this feature the preset is selected only by the user or by R28.

- **R13** — When the preset is not selected, Kaiden must not send a filesystem policy for the sandbox: it keeps OpenShell's default policy, as a sandbox created by any other OpenShell client would. Paths added by the gateway or by provider enrichment are unaffected.
- **R14** — The extension must request a named capability, never filesystem paths. Capability names belong to Kaiden and form a closed set; the extension requests `pty-alloc`. Grants are additive and deduplicated, so two presets requesting `pty-alloc` grant it once, and no extension can request an arbitrary host path. The capability must grant only what in-sandbox PTY allocation needs: never all of `/dev`, and no other policy change. The exact path set must be fixed for the images Kaiden ships and verified against them; PTY allocation may fail on a custom image with a different `/dev` layout, which that verification does not cover.
- **R15** — The capability must be applied when the sandbox is created, because that is the only point at which Kaiden guarantees the grant takes effect. The grant lasts the sandbox's lifetime and cannot be revoked (R11 requires the UI to say so). Kaiden must not offer to add the capability to an existing sandbox.
- **R16** — Selecting the preset without registration must be valid: the sandbox gets the grant and no entry is written.
- **R17** — Registration without the capability must be fully supported and must never warn: interactive SSH does not allocate its PTY inside the sandbox. This extension must never report a missing capability, in the wizard, the details view or a notification. Only the client that needs the capability may report it, and that report must name the client and be based on the sandbox's effective policy — not on the recorded preset selection — because baseline and gateway enrichment add paths too. A missing capability must never be described as breaking plain `ssh`.

### 4.4 Sandbox details

- **R18** — The sandbox details must show the alias of the sandbox's managed entry when one exists and is in effect, and an explicit "not registered" state only when the user's SSH configuration and the managed file could be read and contain no entry for the sandbox. A configuration that cannot be read, or an entry that exists but is not in effect because the managed file is no longer included, must be shown as an error state, never as "not registered". The state must reflect the current configuration every time the details view opens and on every refresh, so edits, deletions and a removed `Include` are reflected.
- **R19** — The alias must be copyable from the sandbox details with a single action.

### 4.5 Cleanup and reconciliation

- **R20** — When a sandbox is deleted, its managed entry must be removed. A cleanup failure must be reported (R25) but must never block the deletion.
- **R21** — When a gateway is deleted, or disappears from Kaiden's gateway list, every managed entry whose `ProxyCommand` targets that gateway must be removed, including entries whose sandbox no longer exists. When Kaiden can establish that a sandbox no longer exists on a known gateway — on activation and whenever it refreshes that gateway's sandbox list — it must remove that sandbox's managed entry too. Entries must never be removed because a gateway's sandbox list could not be read, and a removal must never touch an entry for a different gateway or sandbox.
- **R22** — Disabling or uninstalling the extension must leave the user's SSH configuration valid. The managed file and its `Include` may remain; they must not be corrupted, and SSH to hosts that are not sandboxes must keep working even if the managed file is deleted by hand (OpenSSH ignores an `Include` of a missing file). Re-enabling the extension must adopt the remaining entries (R8), not duplicate them.

### 4.6 Safety

- **R23** — The extension must keep every entry in one managed file that it owns, separate from the user's own configuration, and reference that file from the user's SSH configuration with exactly one `Include` line placed at the top of the file, ahead of every other line (OpenSSH locks each parameter at its first match, so an `Include` placed later never applies). The path must be written in a form that platform's OpenSSH parses: on Windows it is double-quoted, so spaces in the path stay part of it. If an `Include` for that path already exists, it must be reused and moved to the top, never duplicated. Apart from that `Include` line the extension must not modify any line, file or directive, and must preserve the user's line endings; in particular it must not edit or remove blocks that are not in the managed file.
- **R24** — The managed file must be readable and writable only by the same user account that runs Kaiden, and no reader may observe it partially written. Registrations and removals must be serialized, so concurrent operations cannot lose each other's changes.
- **R25** — Registration and cleanup failures must be surfaced to the user as a notification naming the sandbox or gateway and the cause. A state-read failure must be shown as the details error state (R18); a reconciliation read failure removes nothing (R21). No such failure may fail sandbox creation, sandbox deletion or any gateway operation.
- **R26** — Generated entries must not contain secrets. No session token is inlined: `ssh-proxy` mints a fresh session per invocation, and an entry must stay valid without one.

### 4.7 Settings

- **R27** — A setting must control whether the "Register as SSH Host" option is selected when the wizard draft is initialized. It must default to off, must not select the PTY preset, and a change must apply the next time the draft is initialized (opening the wizard or resetting it) without altering a draft that is already open.
- **R28** — A setting must control whether the PTY preset is selected when the wizard draft is initialized. It must default to off, must be independent of R27, and a change must apply on the same terms as R27.

## 5. Acceptance criteria

**AC1 — Created with both selected**
Given the extension is installed, and "Register as SSH Host" and the PTY-allocation preset are selected,
when the user creates a sandbox,
then a process in the sandbox can allocate a PTY (`forkpty`, `script`), a managed entry exists for the sandbox, the details show its alias with a one-action copy, and `ssh -tt <alias> tty` succeeds.

**AC2 — Created with neither selected**
Given the extension is installed and neither is selected,
when the user creates a sandbox,
then its effective policy is identical to a sandbox created with the extension not installed (AC6), no entry is written, and the details show "not registered";
when the user registers it from the details,
then `ssh -tt <alias> tty` succeeds and the effective policy is unchanged.

**AC3 — Only one selected**
Given the extension is installed:
when a sandbox is created with registration but without the preset, then the entry is written, the effective policy is identical to AC2's sandbox, no warning is shown, and interactive `ssh` works;
when a sandbox is created with the preset but without registration, then PTY allocation works and no entry is written;
when another extension's preset grants `pty-alloc` and this extension's preset is not selected, then no warning is shown.

**AC4 — Actions from the details**
Given an existing sandbox, including one created outside Kaiden,
when the user enables registration, then disables it,
then the entry appears, then disappears; the details follow each change; exactly one action is offered at each step; and the sandbox's effective policy and identity are unchanged.

**AC5 — Deletion and reconciliation**
Given registered sandboxes on a gateway,
when a sandbox is deleted, then its entry is removed;
when the gateway is deleted, then every entry that targets it is removed, including entries whose sandbox no longer exists;
when a sandbox is deleted outside Kaiden and Kaiden refreshes that gateway's sandbox list, then its entry is removed;
when the gateway's sandbox list cannot be read, then no entry is removed for that reason;
and no deletion fails because cleanup failed (the failure is reported).

**AC6 — Extension not installed**
Given the extension is not installed,
when the user creates and deletes sandboxes,
then no file under the user's SSH configuration directory is read or written, the details show no SSH host field, and every sandbox keeps the default policy.

**AC7 — Settings**
Given both settings are off, when a new wizard draft is initialized, then both options are unchecked.
When only the registration setting is on, then the registration option is checked and the preset is not.
When only the PTY setting is on, then the preset is checked and the registration option is not.
A change made while a draft is open does not alter that draft and does apply to the next one.
"Use all defaults and create sandbox" creates with the same initial state as the wizard: it writes an entry when the registration setting is on, grants the capability when the PTY setting is on, and does neither when both are off.

**AC8 — Alias format**
Given sandbox `my-sandbox` on gateway `kaiden-local` and another `my-sandbox` on an upstream `openshell` gateway,
when each is registered,
then the aliases are `openshell-my-sandbox+kaiden-local.default` and `openshell-my-sandbox.default`, both usable verbatim as an `ssh` argument and carrying the sandbox name unchanged;
given sandbox `x` on gateway `y-z` and sandbox `x-y` on gateway `z`, then their aliases differ and both registrations survive;
given sandbox `foo` on gateway `x` and sandbox `foo-x` on the upstream gateway, then their aliases differ and both registrations survive;
given the same sandbox registered twice, then one entry remains.

**AC9 — Registration and the preset are independent**
Given a new wizard draft,
when the user selects "Register as SSH Host", then the preset stays unselected, no automatic marker appears, no PTY grant is added, and creating the sandbox writes an entry, shows no warning and allows interactive `ssh`;
when the user selects the preset alone, then the sandbox gets the grant and no entry is written.

**AC10 — Minimum filesystem grant**
Given a sandbox created with the preset and an otherwise identical sandbox created without it,
when their effective policies are compared,
then the only difference is `/dev/pts` read-write — on the images Kaiden ships, `/dev/ptmx` resolves into `/dev/pts` and needs no separate rule — with no `/dev` grant and no other policy change;
and the preset description states that processes in the sandbox can create terminals and read or write other terminals in the sandbox, and that the grant cannot be revoked.

**AC11 — Managed file or Include removed**
Given the extension has written its managed file and its `Include`:
when the managed file is deleted, then SSH to unrelated hosts keeps working and the details show the error state, not "not registered";
when the `Include` line is removed, then the details show the error state;
when registration is completed again in either case, then the managed file and the single top-of-file `Include` are restored, with one entry.

**AC12 — CLI executable on macOS and Linux**
Given the configured OpenShell CLI path contains spaces, registering produces a `ProxyCommand` that runs and `ssh` works.
Given the CLI is discovered on `PATH`, the entry uses bare `openshell`.
Given the CLI path changes, the managed entries are rewritten on the change and once on activation, and `ssh` still works.

**AC13 — Configuration hygiene**
Given any sequence of registrations, removals and extension reinstalls,
when the user's SSH configuration and the managed file are inspected,
then the user's configuration contains exactly one `Include` line for the managed file and it is the first line, the managed file contains one entry per registered sandbox, the user's line endings are unchanged, and SSH to an unrelated host configured in the user's own file keeps working throughout.

**AC14 — Invalid names**
Given a sandbox or gateway whose name does not match `^[A-Za-z0-9][A-Za-z0-9._-]*$`,
when registration is attempted,
then it fails with an error naming the value, a notification reports it, nothing is written, and the user's configuration is unchanged.

**AC15 — Windows client**
Given a Windows machine with the OpenShell CLI installed and on `PATH`,
when a sandbox is registered,
then the `ProxyCommand` uses bare `openshell`, the `Include` is the first line of `%USERPROFILE%\.ssh\config`, and `ssh -tt <alias> tty` succeeds;
given the CLI is installed at a path of the user's choosing, outside `PATH` and containing spaces, and that absolute path is set in `openshell.binary.path`, then the executable is double-quoted, backslashes are preserved, and `ssh -tt <alias> tty` succeeds;
given no CLI is installed, on `PATH` or configured,
when the user opens the wizard or the sandbox details,
then no registration option or action is offered and no SSH configuration is written.

**AC16 — Managed file from an earlier build**
Given an earlier build left managed entries in a different managed file, referenced from the user's SSH configuration,
when the extension is enabled,
then those entries are moved into the managed file, the `Include` names the new path exactly once and remains the first line, the old file is gone, no sandbox becomes registered that was not already, and SSH to the moved sandboxes keeps working.

## 6. Known limitations

- Until OpenShell exposes trusted PTY allocation to in-sandbox clients (the equivalent of the allocation it already does for SSH), this preset is the only way to run a PTY-allocating daemon in a sandbox. It is a sandbox-lifetime risk acceptance: the grant cannot be revoked, a single uid and terminal device namespace are shared by the whole sandbox, and the terminals a process creates are readable and writable by every other process running as that user.
- The grant is create-time only: a sandbox created without it cannot gain it without being recreated, and recreate is not offered by this feature (see the decisions).
- Kaiden manages only its own managed file. Entries written directly by the OpenShell CLI or by hand into another SSH configuration file are not detected, adopted or removed; because the managed file is included first, Kaiden's entry wins for the same alias. A block placed before the `Include` by hand shadows Kaiden's entry, and Kaiden does not detect it.
- Workspaces other than `default` are not supported.
- The `pty-alloc` path set is verified for the images Kaiden ships; a custom image with a different `/dev` layout is not covered (R14).
- Windows: the user supplies the OpenShell CLI, so Kaiden does not control its version — the entry stays pinned to the `ssh-proxy` arguments of v0.1.9 (R5, R7). Kaiden does not bundle, install or upgrade it there. Quoting targets the system OpenSSH client (`ssh.exe`), which runs `ProxyCommand` without a shell, so an SSH client that runs it through a POSIX shell is not covered (R6).

## 7. Open questions

1. Where the registration option renders in the wizard: inside the Sandbox step, or in a separate integrations area. Both are acceptable; it is a rendering decision, not a requirement.
2. Whether a future remote-editor integration option should declare `requiresFeatures: ['pty-alloc']`, so the wizard enables the preset for the clients that actually need it. That option is out of scope for this extension; it is the designed trigger for automatic selection (R12).

## 8. Decisions recorded during review

- Registration does not need the preset and must not warn about it. Interactive SSH allocates its PTY on the trusted side; only in-sandbox terminal daemons need `/dev/pts`.
- Selecting "Register as SSH Host" never selects the preset; automatic selection belongs to an option that genuinely requires the capability (R12).
- Kaiden reads and writes only its managed file, plus the one `Include` line. It does not adopt or remove entries written by other tools (R23).
- The details state is read live. An unreadable configuration, or an entry that is not in effect, is an error state, never "not registered" (R18).
- The settings seed the wizard draft, including the "Use all defaults and create sandbox" path; they never change a draft already open (R27, R28).
- No one-click recreate: recreating a sandbox is destructive (sandbox state, attached volumes) and is only needed by clients that allocate PTYs in-sandbox. If it is offered at all, it is an explicit action with a data-loss warning, never attached to registration.
- Alias readability: the gateway boundary is `+` and names are never escaped. A proposal in review would have percent-encoded the separator inside names, producing aliases like `openshell-durable%2Deagle2.default` that read badly in third-party host pickers; it was never implemented.
- The capability is named (`pty-alloc`), so a future implementation can change what it grants (for example a broker) without changing the extension's API or its selection.
- Windows is supported through the CLI the user installs, not one Kaiden ships. The executable is quoted with double quotes because Win32-OpenSSH hands `ProxyCommand` to `CreateProcess` directly (verified in the Win32-OpenSSH sources: `ssh_proxy_connect` calls `posix_spawnp` with the raw command line, and the shim calls `CreateProcessW`, with no `cmd.exe`), so backslashes stay literal and nothing is expanded. POSIX single quotes would be passed through as literal characters and break the path.
