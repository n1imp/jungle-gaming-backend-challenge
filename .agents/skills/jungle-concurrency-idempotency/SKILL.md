---
name: jungle-concurrency-idempotency
description: Use when an approved Jungle Gaming issue covers concurrent wallet updates, persistent idempotency, duplicate requests, or crash recovery.
---

# Jungle concurrency and idempotency

Use when an approved issue covers concurrent financial writes or replay. Follow accepted ADR 0004 and C1–C10 in `docs/CONCURRENCY-IDEMPOTENCY.md` for wallet locking, identity, canonicalization, replay, reservation, recovery, and retry design. These are design decisions, not evidence of runtime implementation. Keep transaction boundaries and acceptance outcomes traceable to canonical sources. Do not reopen accepted choices or choose a policy that remains open.

Review same-key/same-payload replay, differing-payload conflicts, canonical identity, stored response and uniqueness under simultaneous requests. Trace lock ordering and uncertain commit recovery against C1–C10; do not copy or reinterpret those specifications. Keep the official scenarios traceable: 50 duplicate bets, two concurrent bets of 80 against balance 100, independent wallets in parallel, and at least three instances when the baseline calls for them. These are acceptance scenarios, not permission to run tests; execute them only when the issue authorizes those tests and the required disposable infrastructure is available. Prefer controlled barriers and bounded polling over arbitrary sleeps. Preserve independent actors and assert durable transaction, balance, ledger, inbox/outbox, and replay outcomes where applicable.

Q-02, Q-03, and Q-07 are resolved at design level by integrated ARC-004. Do not infer decisions for Q-08 or Q-12, which remain open. Report observed results separately from unexecuted scenarios. Use `jungle-verification-release` for evidence reporting.
