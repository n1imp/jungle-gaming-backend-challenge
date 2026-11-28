---
name: jungle-verification-release
description: Use when validating an approved Jungle Gaming issue or preparing its evidence-backed PR handoff.
---

# Jungle verification and release

Use when validating an approved issue or preparing its PR. Map each acceptance criterion to inspected files, executed commands, or an explicit gap. Run only checks authorized by the issue and appropriate to the change; do not run backend tests, services, migrations, or indexers for a documentation/configuration task.

For each check, record the exact command, exit status, and observed result. When applicable, inspect safe correlation identifiers and secret exposure in logs, health/readiness, required metrics, failure/retry/lag/latency behavior, and reconciliation. Use available approved scanners only when authorized. Inspect actual project scripts before selecting Bun tests, typecheck, lint, Compose validation or integration checks; do not require checks outside issue scope. Separate documented behavior, static inspection, executed test evidence, failure, blocked work, and work not run. Never claim PASS without observed output. Inspect the final diff for unauthorized paths, secrets, personal paths, and unrelated changes. Report limitations and residual risks, and do not merge, push to `main`, or provide final approval as executor.

Use the domain skill relevant to the issue for its specific invariants. An unavailable scanner, service, or runtime capability is a limitation, not evidence of success.
