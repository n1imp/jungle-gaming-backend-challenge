---
name: jungle-postgres-migrations
description: Use when an approved Jungle Gaming issue includes PostgreSQL schema or migration work.
---

# Jungle PostgreSQL migrations

Use only when an approved issue includes PostgreSQL schema or migration work. Follow accepted ADR 0003 and P1–P9 in `docs/PERSISTENCE.md`; treat Q-11 as a gate for real driver/ORM compatibility. Do not treat a proposed design as proof of runtime behavior.

Inspect existing schema and migration conventions; do not use schema sync as a migration shortcut. Trace exact monetary storage, constraints, keys, indexes, triggers, transaction behavior, and existing data. Consider lock duration and rollback/data-loss effects. When authorized, validate constraints and failure cases against real PostgreSQL and run up/down/up only against an authorized disposable database; never infer permission to destroy data or use production credentials. Record commands, results, ordering, and rollback limits. Return unresolved schema or architecture choices to the Tech Lead.

This skill does not authorize migrations or database tests outside the issue.
