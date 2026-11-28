---
name: jungle-financial-correctness
description: Use when an approved Jungle Gaming issue changes or reviews exact money, wallet effects, wager rules, ledger entries, reversals, or reconciliation.
---

# Jungle financial correctness

Use when an approved issue changes or reviews financial behavior. Treat `docs/DOMAIN-RULES.md` BR-01–10 and accepted ADR 0002 as canonical; trace each affected requirement through domain, contract, persistence, and output. Do not infer implementation details that those sources leave open.

Check exact fixed-scale arithmetic and currency without floating-point money, input boundaries and limits, nonnegative balances, transaction eligibility and state, immutable ledger effects, reversals, and reconciliation as applicable. Preserve boundary coverage for precision, sign, zero, insufficient funds, reversal eligibility, exact arithmetic and overflow; derive expected balances independently and do not invent reversal semantics. Verify atomicity across wallet, transaction, ledger and applicable inbox/outbox effects (BR-10). Report missing or changed coverage; do not weaken tests to manufacture a pass. Return unresolved currency, reversal, idempotency, or persistence semantics to the Tech Lead.

For tests and release claims, use `jungle-verification-release`. This skill does not authorize implementation or tests outside the issue.
