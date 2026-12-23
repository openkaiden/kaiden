# Host presets extension

This extension registers the default host presets for agent sandboxes, so users
don't have to type the hostnames of common services one by one.

Presets: `github`, `python`, `javascript`, `java`, `rust` and `go`.

Each preset lists exact hostnames (no wildcards) that the matching toolchain
contacts to download packages. They are added to the sandbox network policy when
the preset is selected in the agent sandbox creation wizard.

Some downloads redirect to other services. For example, Go modules that are not
served by the Go proxy are fetched from their VCS host, so enable the `github`
preset as well.
