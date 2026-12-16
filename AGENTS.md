# Commerce engineering instructions

Commerce owns its persisted business records. Preserve existing API contracts, appointment instants, authorization, locking, idempotency and recovery guarantees unless the approved task explicitly changes them.

## Scope and implementation

- Investigate only the affected code path and the dependencies needed to verify the requested outcome. Keep the change within the approved scope and stop as soon as the acceptance criteria are met.
- Make the smallest necessary code change. Prefer deletion, reuse and correction of existing mechanisms. Add helpers, abstractions, validators, configuration, state or compatibility layers only when required by the task.
- Record unrelated defects in the existing [TODO](../TODO.md) without investigating or fixing them. If a task explicitly restricts editable files, report the finding without editing the TODO.
- Target 5–10 minutes for ordinary tasks. If substantially more work is needed, explain the concrete reason before continuing. Obtain approval before expanding scope.

## Verification and authorization

- Routine local development and verification within the approved scope are pre-authorized, subject to execution-environment permissions. Reuse existing test infrastructure and running local services when suitable.
- Run only directly relevant regression tests. Scale verification to concrete risks, especially payment, authorization, booking mutations and recovery. Preserve existing safety guarantees.
- Run broad test suites, repository-wide type checks, repeated baseline comparisons or live integration journeys only when explicitly requested or when a concrete risk warrants them. State the risk and why focused checks are insufficient. Repeat a successful check only when a relevant change or a specific verification gap warrants it.
- For authorized Commerce browser verification, reuse the [shared Playwright and Clerk procedure](../dialogcart/scripts/booking-e2e/README.md#authenticated-browser-testing). Verify the signed-in operator’s identity, tenant and permissions before writes and corroborate outcomes with authoritative business records.
- Report the checks actually run and any material gaps.
