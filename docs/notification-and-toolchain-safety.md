# Notification and toolchain safety

Notification badges must use the server's unread total rather than counting
only the currently loaded page. Wallet changes reset all wallet-scoped state,
and optimistic mutations must keep the authoritative count consistent.

The npm support range must also agree across package engines, the preinstall
guard, documentation, and tests. Dependency remediation should be recorded per
lockfile and should not use unreviewed blanket overrides.
