---
name: jungle-sqs-reliability
description: Use when an approved Jungle Gaming issue covers message delivery, inbox/outbox, retries, pending references, acknowledgements, or recovery.
---

# Jungle SQS reliability

Use when an approved issue covers asynchronous message handling. Trace receive, durable deduplication, transaction commit, acknowledgement, and publishing against accepted event contracts and transaction boundaries. Confirm where specified that HTTP and SQS share the same business use case. Distinguish inbox delivery deduplication from business request identity. Assume at-least-once delivery; do not claim exactly-once transport. Check inbox/outbox atomicity, post-commit acknowledgement, concurrent publisher claims and duplicates after publish-before-mark only where specified.

Keep pending-reference policy, TTL, retry/backoff, DLQ, visibility timeout, and shutdown behavior open when the canonical decisions leave them open. In particular, do not fix ARC-005 or Q-08/Q-12 by inference. When authorized, cover redelivery, crash after commit before acknowledgement, restart and out-of-order references using real local queue infrastructure; never publish to an external production queue. Report durable outcomes and reconciliation evidence separately from unexecuted scenarios.

Use `jungle-verification-release` for evidence reporting. This skill does not authorize infrastructure or tests outside the issue.
