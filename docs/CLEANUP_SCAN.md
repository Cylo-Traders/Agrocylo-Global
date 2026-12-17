# Cleanup and security scan — 2026-12-17 (refresh of 2026-10-26)

Reviewed repository commit `b7c7ebd0` (working tree included during scan). This refresh updates the 2026-10-26 snapshot; it is not a security certification or mainnet approval.

## Scope / method

- Re-read the 2026-10-26 report and validated its claims against current tree.
- Checked for leftover generated output directories (`target/`, `.next/`, `dist/`, `*.tsbuildinfo`, Soroban test snapshot dirs) — none found in working tree.
- Checked tracked executable source/test files — none found (`git ls-files -s` shows mode 100644 for tracked source/test files).
- Ran `npm audit --omit=dev --json` (root workspace) for current dependency-advisory counts.
- Ran `scripts/check-prisma-versions.js` (passes).
- Confirmed previously removed stale files remain absent (`server/tsconfig.build.json`, `server/src/middleware/rateLimitStore.ts`, `server/src/__mocks__/prisma.ts`, `agro-production/client/src/app/escrow/page.tsx`, `server/src/utils/explorer.ts`).

## 2026-10-26 findings status

| 2026-10-26 finding | Status | Notes / next step |
| --- | --- | --- |
| Generated build/test output removed (9.7 GiB) | Resolved (still clean) | No regenerable output directories present in current tree. |
| 51 unreachable frontend modules removed | Resolved | Files remain removed; no reintroduction detected by this scan. |
| 4 unused backend files removed | Resolved | Files remain absent. |
| Unlinked `/escrow` sandbox page removed | Resolved | `agro-production/client/src/app/escrow/page.tsx` remains absent. |
| 17 unused direct deps / lockfile cleanup | Resolved | Lockfiles remain normalized; no reinstall performed. |
| Executable bits removed from 7 TS source/test files | Resolved | No tracked executable source/test files found. |
| Root `.dockerignore` excludes generated/local artifacts | Resolved | `.dockerignore` still contains these exclusions. |
| Next.js/Sentry/frontend advisories | Still open (superseded counts) | Current root `npm audit --omit=dev`: 1 critical, 12 high, 12 moderate, 3 low (28 total). Owner: frontend/platform maintainers; handle via normal dependency-upgrade PRs per `docs/DEPENDENCY_UPGRADE_POLICY.md`. Not duplicated as a new issue here. |
| Backend `proxy-addr` / upload / image-processing / Prisma tooling / test tooling advisories | Still open (superseded counts) | Included in current audit totals above; requires compatibility-reviewed upgrades. |
| Wallet kit transitive dependency advisories | Still open | Track with dependency-upgrade work; avoid forced downgrades without compatibility review. |
| `crypto-bigint 0.5.5` (RUSTSEC-2026-0387, patched `>=0.7.6`) | Still open / needs compatibility review | Transitive via Soroban SDK graph; do not bump blindly. Owner: contracts/platform. |
| Unmaintained Rust crate warnings | Still open (low) | Review during Soroban SDK/toolchain upgrades. |
| Marketplace server / production server lockfile advisory counts from 2026-10-26 | Historical snapshot | Counts changed since 2026-10-26; current scan recorded root workspace audit only. Re-run per-lockfile audits before release decisions. |
| Production-server TypeScript checking blocked by missing generated Prisma exports / existing errors | Historical / verify before release | Not re-proven in this doc refresh; treat as release gate, not resolved. |
| `check-shared-versions --verify-lockfile` reported missing hoisted `eslint-config-next` entries | Historical | Re-run `npm run check:versions -- --verify-lockfile` in release CI before relying on this status. |

## Current validation notes (this refresh)

- `scripts/check-prisma-versions.js`: pass.
- `npm audit --omit=dev --json` (root workspace): 1 critical, 12 high, 12 moderate, 3 low (28 vulnerabilities; package-count semantics apply as in 2026-10-26).
- No source/config files were deleted in this refresh; this was a documentation/status refresh only.

## Remaining actionable next steps

- Plan dependency upgrades for Next.js/Sentry and audit-reported packages in lockstep per `docs/DEPENDENCY_UPGRADE_POLICY.md`; prioritize critical/high reachable in production paths.
- Re-run per-package lockfile audits (`server`, `agro-production/server`) and CI type/lint/build gates on the release candidate.
- Review Soroban SDK transitive crypto dependencies before mainnet-facing release; track RUSTSEC applicability separately from npm audit noise.
