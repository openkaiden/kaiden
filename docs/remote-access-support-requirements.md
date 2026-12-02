# Remote access support — Requirements

## 1. Overview

Kaiden runs OpenShell sandboxes, but the work happens on the host: a terminal, Visual Studio Code, an agentic development environment (ADE). Those tools need remote access to the sandbox.

Remote access is provided by extensions, not by Kaiden. An extension advertises the `remote-access` capability and contributes what its tool needs:

| Extension           | Depends on          | Contributes                                      |
| ------------------- | ------------------- | ------------------------------------------------ |
| SSH Host            | —                   | SSH host entries in the user's SSH configuration |
| Generic ADE Support | SSH Host            | read-write `/dev/pts` in the sandbox policy      |
| Visual Studio Code  | Generic ADE Support | read-write `/dev/ptmx` in the sandbox policy     |

Kaiden owns the UI. When at least one provider is active, the creation wizard shows a single **Enable remote access** checkbox, and the sandbox details show a remote access section. Checking the box applies every provider's grants to the new sandbox and lets each provider register it.

Interactive SSH needs no grant: OpenShell allocates the session PTY outside the sandbox, so `ssh -tt` works under the default policy (verified with v0.1.9). The grants exist for processes _inside_ the sandbox that allocate their own PTY, such as VS Code Server's `ptyHost`.

## 2. Terms

| Term                   | Meaning                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| Remote access provider | An extension that advertises `remote-access`.                                             |
| Grant                  | A read-write path a provider adds to the create-time sandbox policy, such as `/dev/pts`.  |
| Managed file           | The OpenSSH configuration file the SSH Host extension owns, separate from the user's own. |
| Managed entry          | One `Host` block in the managed file, tunnelling to one sandbox on one gateway.           |
| Alias                  | The `Host` name of a managed entry: what `ssh` is given.                                  |
| User SSH configuration | `~/.ssh/config`, or `%USERPROFILE%\.ssh\config` on Windows.                               |
| Remote access enabled  | The sandbox was created with the checkbox ticked, or enabled from its details.            |
| Wizard draft           | The state the create wizard edits and creates from, including "Use all defaults".         |

## 3. Composition

Dependencies use the extension manifest's `extensionDependencies`. Kaiden already orders activation by them and refuses to activate an extension whose dependency is missing or disabled, so the chain is enough: remote access always includes SSH, and the ADE grants stack on top of it.

When a sandbox is created with remote access enabled:

1. Kaiden merges the grants of every active provider into the policy it sends with the create request.
2. Once the sandbox exists, Kaiden notifies every active provider, and each does its registration work. For the SSH Host extension that is writing the entry.

With SSH Host alone the sandbox gets an SSH entry and no policy. With Generic ADE Support installed it also gets `/dev/pts`; with Visual Studio Code installed it also gets `/dev/ptmx`. That is deliberate: the checkbox means "make this sandbox usable by my development tools", and PTY access can only be granted at creation.

## 4. Requirements

### 4.1 Capability and UI

- **R1** — The `remote-access` capability is advertised by an extension through the extension API. Kaiden shows the wizard checkbox and the details section only while at least one installed, enabled extension advertises it, and hides both otherwise. With no provider, Kaiden reads and writes no SSH configuration and sends no grants.
- **R2** — The creation wizard shows one **Enable remote access** checkbox in the Sandbox step. It is not per-extension, it names no provider, and it shows no provider icon. It starts unchecked, including on the "Use all defaults and create sandbox" path, and no setting changes that. Its description states that tools in the sandbox get PTY access that cannot be revoked, and that an SSH host entry is written to the user's SSH configuration.
- **R3** — The sandbox details show one **Remote access** section while a provider is active. Providers supply the state and perform the operations; Kaiden owns the label, layout and placement. The section shows the connection string with a one-action copy when remote access is enabled, an explicit "not enabled" state otherwise, and exactly one action at a time: **Enable remote access** when the state is not enabled or is an error, **Disable remote access** when it is enabled. The state is read live, so manual edits, a deleted managed file or a removed `Include` are reflected. Enabling from the details writes or repairs the SSH entry only: it never changes the sandbox policy.
- **R4** — A provider activates only when its dependencies are installed and active. A provider that cannot activate contributes no grants, no state and no action, and Kaiden reports the missing dependency as it does for any extension. Disabling or uninstalling SSH Host therefore disables Generic ADE Support and Visual Studio Code as well.

### 4.2 Policy grants

- **R5** — A provider declares its grants at registration: absolute, read-write sandbox paths. Kaiden validates them (absolute, non-empty, deduplicated) and refuses to activate a provider whose grants are invalid, naming the provider and the path. An invalid grant is never written into a policy.
- **R6** — Grants are applied only when the checkbox is ticked, as one merged policy on top of OpenShell's default. They are additive: no provider can remove, weaken or redefine a default path or another provider's grant. With the checkbox unticked no policy is sent, so the sandbox keeps the default policy, exactly as if Kaiden had no providers.
- **R7** — Grants are create-time only. Kaiden must not offer to add, change or remove them on an existing sandbox, and must not recreate a sandbox to gain them. The wizard description states that they last for the sandbox's lifetime and cannot be revoked, and that every process in the sandbox running as the sandbox user can read and write the granted paths.
- **R8** — Plain SSH must never warn about missing grants: interactive SSH does not need them. Only the client that needs a grant may report it, naming itself and reading the sandbox's effective policy rather than the recorded selection. A missing grant must never be described as breaking `ssh`.

### 4.3 SSH Host extension

- **R9** — SSH host support must be an installable extension. When it is not installed, disabled or uninstalled, Kaiden must not create, read, modify or remove any SSH configuration. It needs a usable OpenShell CLI: Kaiden provides one on macOS and Linux; on Windows the user installs it and points Kaiden at it with `openshell.binary.path`, or exposes it on `PATH`. A configured path is used as-is and wins over `PATH`. With no CLI resolvable, no entry is written and the enable action is not offered, but existing entries are still shown.
- **R10** — Remote access is a per-sandbox choice. Installing or enabling the extension registers no existing sandbox and changes no policy, and creating a sandbox without remote access writes nothing. The only writes allowed on activation are to entries Kaiden already owns: removing stale ones (R18), rewriting them to match the current executable or entry format (R14), and moving them from an earlier build's location (R24).
- **R11** — When a sandbox is created with remote access enabled, the extension writes exactly one managed entry for it, once the sandbox exists. A failure is reported (R21) and never fails the creation.
- **R12** — The details operations enable and disable remote access for an existing sandbox, including one created outside Kaiden. Enabling writes or repairs the entry and the `Include`; disabling removes the entry. Neither may restart, recreate or modify the sandbox. A failure is reported and the action stays available.
- **R13** — The managed entry must contain exactly the directives `openshell sandbox ssh-config` emits at v0.1.9, with only the `Host` value and the `ProxyCommand` executable set by Kaiden. The workspace is `default`, the only workspace Kaiden supports:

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

  The entry carries no token or other secret: `ssh-proxy` mints a fresh session on every invocation.

- **R14** — The `ProxyCommand` executable is the OpenShell CLI Kaiden uses: the absolute path of the bundled or configured binary, quoted for the platform so a path with spaces works — POSIX quoting on macOS and Linux, double quotes on Windows, where Win32-OpenSSH passes `ProxyCommand` to the process without a shell and backslashes stay literal. A path that cannot be represented that way is refused with an error naming it, and nothing is written. The executable is bare `openshell` when the CLI was discovered on `PATH`. When the CLI changes, entries that point at the old executable are rewritten when the change happens and once on activation.
- **R15** — The alias is `openshell-<sandbox>.default` on the gateway named exactly `openshell`, and `openshell-<sandbox>+<gateway>.default` on every other gateway. Names appear verbatim, never escaped, encoded or truncated; `+` is the separator because it cannot occur in a name, so two different `(sandbox, gateway)` pairs always get different aliases. Sandbox and gateway names must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`; otherwise registration is refused with an error naming the value and nothing is written. The trailing `default` is the workspace. An alias is stable for a given pair and usable verbatim as an `ssh` argument.
- **R16** — A managed entry is identified by the `sandbox` and `gateway` values of its `ProxyCommand`, never by its `Host` line, and identification must not depend on how the executable is quoted. Registering a sandbox that already has an entry rewrites it in place, whatever alias it currently has, and collapses duplicates into one block. Only the managed file is touched.
- **R17** — The details show the alias when the entry exists and is in effect, and it is copyable with one action. "Not enabled" is shown only when the user's SSH configuration and the managed file were both read and contain no entry. A configuration that cannot be read, or an entry that is not in effect because the managed file is no longer included, is an error state, never "not enabled".
- **R18** — When a sandbox is deleted, its entry is removed. When a gateway is deleted or disappears from Kaiden's gateway list, every entry that targets it is removed, including entries whose sandbox no longer exists. When Kaiden can establish that a sandbox no longer exists on a known gateway — on activation and on each successful sandbox-list refresh — its entry is removed too. Nothing is removed because a sandbox list could not be read, and a removal never touches another gateway's or sandbox's entry. Failures are reported (R21) and never block the operation.
- **R19** — All entries live in one managed file that the extension owns. The user's SSH configuration references it with exactly one `Include` line, placed first (OpenSSH locks each parameter at its first match, so a later `Include` would never apply), written in the form that platform's OpenSSH parses, double-quoted on Windows. An existing line for the same path is reused and moved to the top, never duplicated. Apart from that line the extension modifies nothing: no other line, file or directive, no entry outside the managed file, and the user's line endings are preserved.
- **R20** — The managed file is readable and writable only by the account that runs Kaiden, is never observed partially written, and registrations and removals are serialized so concurrent operations cannot lose each other's changes.
- **R21** — Registration and cleanup failures are reported as a notification naming the sandbox or gateway and the cause. A state-read failure shows the details error state (R17), and a reconciliation read failure removes nothing (R18). No failure may fail sandbox creation, deletion or any gateway operation.
- **R22** — Disabling or uninstalling the extension leaves the user's SSH configuration valid. The managed file and its `Include` may remain; SSH to unrelated hosts keeps working even if the managed file is deleted by hand, because OpenSSH ignores an `Include` of a missing file. Re-enabling adopts the remaining entries, never duplicates them.
- **R23** — The extension generates and maintains the entries itself and must not call the OpenShell CLI to produce SSH configuration. It provides no SSH server or SSH configuration inside the sandbox.
- **R24** — When an earlier build kept its managed file elsewhere, the extension moves those entries into the managed file on activation, repoints the single `Include` to the new path, and deletes the old file once it is empty. Blocks that Kaiden does not manage stay where they are, and so does their file.

### 4.4 Generic ADE Support extension

- **R25** — Generic ADE Support depends on SSH Host and advertises `remote-access`. It contributes exactly one grant, read-write `/dev/pts`, for ADEs that allocate PTYs inside the sandbox. It contributes no SSH configuration, no state and no UI of its own.

### 4.5 Visual Studio Code extension

- **R26** — The Visual Studio Code extension depends on Generic ADE Support and advertises `remote-access`. It contributes exactly one grant, read-write `/dev/ptmx`, and ships the Visual Studio Code logo as its extension icon. It contributes no SSH configuration, no state and no UI of its own.

## 5. Acceptance criteria

**AC1 — No provider installed**
Given no remote-access extension is installed,
when a sandbox is created or deleted,
then the wizard shows no remote access checkbox, the details show no remote access section, no file under the user's SSH configuration directory is read or written, and every sandbox keeps the default policy.

**AC2 — SSH Host alone, remote access off**
Given only SSH Host is installed and the checkbox is unticked,
when the sandbox is created,
then no entry is written, the effective policy is identical to AC1, and the details show "not enabled";
when the user enables remote access from the details,
then one entry appears, `ssh -tt <alias> tty` succeeds, and the effective policy is unchanged;
when the user disables it,
then the entry disappears and the details follow each change.

**AC3 — SSH Host alone, remote access on**
Given only SSH Host is installed,
when a sandbox is created with the checkbox ticked,
then exactly one entry exists for it, `ssh -tt <alias> tty` succeeds, and the effective policy is identical to AC1.

**AC4 — With Generic ADE Support**
Given Generic ADE Support is installed and the checkbox is ticked,
when a sandbox is created,
then an entry exists, `ssh` works, a process in the sandbox can allocate a PTY (`forkpty`, `script`), and the effective policy differs from AC1 only by read-write `/dev/pts`.

**AC5 — With Visual Studio Code**
Given Visual Studio Code is installed and the checkbox is ticked,
when a sandbox is created,
then an entry exists and the effective policy grants read-write `/dev/pts` and `/dev/ptmx`.

**AC6 — Everything installed, remote access off**
Given all providers are installed and the checkbox is unticked,
when a sandbox is created,
then its effective policy is identical to AC1 and no entry is written;
when remote access is enabled from the details,
then the entry is written and the policy stays unchanged.

**AC7 — Dependencies**
Given SSH Host is disabled or uninstalled,
then Generic ADE Support and Visual Studio Code do not activate, the wizard shows no checkbox, the details show no section, and a new sandbox gets the default policy.
Given Visual Studio Code is uninstalled,
then Generic ADE Support and SSH Host keep working and a new sandbox with the checkbox ticked gets `/dev/pts` only.

**AC8 — Details state and actions**
Given an existing sandbox, including one created outside Kaiden,
when the details are opened, then exactly one action is offered and the state matches the configuration;
when the managed file is deleted, or its `Include` is removed, then the details show the error state, not "not enabled";
when the entry is registered again, then the managed file and the single top-of-file `Include` are restored, with one entry;
the alias is copyable with one action.

**AC9 — Aliases**
Given sandbox `my-sandbox` on gateway `kaiden-local` and another `my-sandbox` on an upstream `openshell` gateway, then their aliases are `openshell-my-sandbox+kaiden-local.default` and `openshell-my-sandbox.default`, both usable verbatim as `ssh` arguments.
Given `x` on `y-z` and `x-y` on `z`, and `foo` on `x` and `foo-x` on the upstream gateway, then their aliases differ and all registrations survive.
Given the same sandbox registered twice, then one entry remains.

**AC10 — Deletion and reconciliation**
Given registered sandboxes on a gateway,
when a sandbox is deleted, then its entry is removed;
when the gateway is deleted, then every entry for it is removed, including entries whose sandbox no longer exists;
when a sandbox is deleted outside Kaiden and Kaiden refreshes that gateway's sandbox list, then its entry is removed;
when the sandbox list cannot be read, then no entry is removed for that reason;
and no deletion fails because cleanup failed.

**AC11 — Configuration hygiene**
Given any sequence of registrations, removals and extension reinstalls,
when the user's SSH configuration and the managed file are inspected,
then the user's configuration contains exactly one `Include` line for the managed file, it is the first line, the managed file holds one entry per enabled sandbox, the user's line endings are unchanged, and SSH to an unrelated host keeps working.

**AC12 — Missing CLI or invalid configuration**
Given no OpenShell CLI is resolvable,
when the wizard or the details are opened,
then no enable action or entry is offered and nothing is written, while existing entries are still displayed.
Given a sandbox or gateway name that does not match `^[A-Za-z0-9][A-Za-z0-9._-]*$`,
when registration is attempted,
then it fails with an error naming the value, a notification reports it, and nothing is written.

**AC13 — Windows client**
Given a Windows machine with the OpenShell CLI on `PATH`,
when a sandbox is registered,
then the `ProxyCommand` uses bare `openshell`, the `Include` is the first line of `%USERPROFILE%\.ssh\config`, and `ssh -tt <alias> tty` succeeds.
Given the CLI lives outside `PATH` at a path containing spaces and set in `openshell.binary.path`, then the executable is double-quoted, backslashes are preserved, and `ssh -tt <alias> tty` succeeds.

**AC14 — Managed file from an earlier build**
Given an earlier build left managed entries in a different managed file, referenced from the user's SSH configuration,
when the extension is enabled,
then those entries move into the managed file, the `Include` names the new path exactly once and stays first, non-Kaiden blocks stay in place, no sandbox becomes registered that was not already, and SSH to the moved sandboxes keeps working.

## 6. Known limitations

- In-sandbox PTY allocation is a sandbox-lifetime risk acceptance: the grant cannot be revoked, a single uid and terminal namespace are shared by the whole sandbox, and the terminals a process creates are readable and writable by every other process running as that user.
- Grants are create-time only; a sandbox created without them must be recreated to gain them, and this feature does not offer that.
- Kaiden manages only its own managed file. Entries written by the OpenShell CLI or by hand into another file are not detected, adopted or removed. Because the managed file is included first, Kaiden's entry wins for the same alias, unless the user placed a block before the `Include`.
- Workspaces other than `default` are not supported.
- The granted paths are verified for the images Kaiden ships; a custom image with a different `/dev` layout is not covered.
- On Windows the user supplies the OpenShell CLI, so its version is out of Kaiden's control; entries stay pinned to the `ssh-proxy` arguments of v0.1.9. Quoting targets the system `ssh.exe`, which runs `ProxyCommand` without a shell; a client that runs it through a POSIX shell is not covered.
- A dependent extension cannot activate without its dependency: uninstalling SSH Host also removes the ADE grants from new sandboxes.

## 7. Decisions

- Remote access is a capability, not a set of per-extension wizard options: one checkbox, one place to look, whatever tools the user has installed.
- Kaiden owns the wizard and details UI; providers contribute behaviour and state, not rendering.
- Each provider owns its grants and declares them as paths. Kaiden merges them additively, deduplicates them and validates their syntax; a provider cannot weaken the default policy or another provider's grant.
- Checking the box enables every active provider, so installing an ADE extension adds its grant to every sandbox created with remote access, even though plain SSH does not need it.
- There is no setting for the checkbox: it always starts unchecked. A default-on setting is a possible follow-up, not part of this feature.
- The details action writes only SSH configuration. PTY grants are creation-time facts and the UI must not imply otherwise.
- The details state is read live; an unreadable configuration or an entry that is not in effect is an error state, never "not enabled".
- Provider dependencies use `extensionDependencies`; the chain SSH Host ← Generic ADE Support ← Visual Studio Code expresses what each tool needs without Kaiden knowing the tools.
- Alias readability: the gateway boundary is `+` and names are never escaped, so third-party host pickers show readable aliases.
