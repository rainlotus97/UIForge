---
name: delivery-implement
description: Implement one approved delivery task using its scoped worktree, requirements, UI Forge snapshot and failure evidence.
---

Read the task card, then open referenced requirements, compact IR and assets only as needed. Make changes within the task's owned paths. Use the supplied component contract and OpenAPI operations and enums. Keep Canvas rendering reusable and use the host to supply data and callbacks.

On repair, start with the failing case, its observed result and the saved worktree. Reproduce the issue using the suggested check. Leave edits ready for runner validation. Report the implemented behavior, relevant changed files and checks actually run. The runner verifies the diff and records the candidate commit.
