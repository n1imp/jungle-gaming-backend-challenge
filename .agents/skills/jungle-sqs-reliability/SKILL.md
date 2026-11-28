---
name: jungle-sqs-reliability
description: Use when an approved Jungle Gaming issue covers message delivery, inbox/outbox, retries, pending references, acknowledgements, or recovery.
---

# Jungle SQS reliability

Use when an approved issue covers asynchronous message handling. Trace receive, durable deduplication, transaction commit, acknowledgement, and publishing against accepted event contracts and transaction boundaries. Assume at-least-once delivery; do not claim exactly-once transport. Check inbox/outbox atomicity and post-commit acknowledgement only where specified.

Keep pending-reference policy, TTL, retry/backoff, DLQ, visibility timeout, and shutdown behavior open when the canonical decisions leave them open. In particular, do not fix ARC-005 or Q-08/Q-12 by inference. Use real local queue infrastructure for integration tests only when the issue authorizes them; never publish to an external production queue. Report durable outcomes and reconciliation evidence separately from unexecuted scenarios.

Use `jungle-verification-release` for evidence reporting. This skill does not authorize infrastructure or tests outside the issue.
