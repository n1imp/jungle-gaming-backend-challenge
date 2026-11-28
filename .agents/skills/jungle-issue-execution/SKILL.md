---
name: jungle-issue-execution
description: Use when executing an approved Jungle Gaming backend issue and preparing its scoped, evidence-backed PR.
---

# Jungle issue execution

Use only for an approved task in the Jungle Gaming backend challenge. This skill supplements, and never expands, the authority of the issue, accepted decisions, repository `AGENTS.md`, or session controls.

1. Confirm repository, isolated worktree, branch, clean/dirty state, approved issue, complete issue body and comments, and applicable accepted decisions. Keep unrelated worktrees and branches untouched.
2. Convert the issue's criteria into a small implementation and validation plan. Inspect the actual project scripts and approved stack before choosing checks; use Bun for application tasks when that is the approved stack. Resolve scope or architecture ambiguity through the Tech Lead on the issue before dependent changes.
3. Perform only actions approved by the issue. Authorization for a task does not bypass sandbox restrictions or native approval requests. Do not ask again for approval already explicitly granted for the same action and scope.
4. Preserve local work and use the recovery procedures in `AGENTS.md` after recoverable failures. Do not reset, force, or repeat external side effects before checking persisted state.
5. Validate only applicable criteria, report actual commands and outcomes, and distinguish documented support from runtime evidence. Commit only authorized files and open a PR only when authorized, referencing the issue with `Refs #N`. Never push directly to `main`, merge, or close the issue.

Read `jungle-verification-release` when preparing acceptance evidence or a PR. Read other Jungle skills only when their specific domain is part of the approved issue.
