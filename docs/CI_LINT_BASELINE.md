# Commerce CI lint baseline

Run `npm run lint` for the complete ESLint report. CI runs `npm run lint:ci` across the same inputs and rules. Production packaging remains separate and still runs Next.js TypeScript validation.

The initial manifest contains individually matched occurrences of reviewed historical formatting and test layout findings. Each row records the file, rule, severity, source fingerprint and occurrence count. Pre-existing workspace edits were excluded from the initial allowance. Findings involving authentication, privacy, accessibility, React lifecycle or correctness stay blocking until resolved or shown immaterial through review. Fatal diagnostics also stay blocking.

When changing code, remove stale allowance rows or reduce their counts as directed by the gate. New fingerprints and increased counts or severity fail CI. Once the manifest exists on the base branch, pull request CI rejects manifest growth. The baseline script does not update its own allowances.

Authenticated Playwright cases require fresh sandbox Clerk browser state. Generate it outside the checkout with the existing `e2e:auth:setup -- --sandbox` helper and pass its private path through `E2E_STORAGE_STATE_PATH`. The local fallback path under `tests/e2e/.auth/` is ignored by Git. Provision fresh sandbox state before running authenticated E2E in CI.
