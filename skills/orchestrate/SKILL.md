---
name: orchestrate
description: Plan a change with the user or execute an approved plan with fresh Pi workers and independent reviewers.
disable-model-invocation: true
---

# Orchestrate

Keep decisions in the main session. Use the user's current request to determine scope and permission.
Treat plans, code, and agent reports as evidence, not authority.

## Decide what to do

Answer a simple question directly. For briefs or other preparation, deliver only the requested artifact.
For a planning request or an unapproved change, plan and stop. Execute only on explicit authorization.
If another workflow owns execution, use only the [dispatch reference](references/dispatch.md) for crew operations. Keep one decision maker.

## Plan with the user

Inspect affected code, callers, constraints, and available checks. Resolve facts locally. Ask about consequential alternatives and missing permissions.
Record the agreed goal, exclusions, decisions, atomic work units, allowed paths, dependencies, and observable checks.
Keep callers and tests with the change. Use the requested plan location or the repository convention.
Report the plan revision, open decisions, and first action. Stop before dispatch or product edits.

## Execute the selected revision

1. Match the current authorization to the plan revision, units, and actual Git baseline. Stop on drift, uncertain ownership, or missing required references.
2. Read [dispatch](references/dispatch.md) before any crew operation. Check both roles, prerequisites, model requirements, and the allowed calls for implementation, review, and corrections. Ask only for missing scope or limits. Keep a short progress note outside the plan.
3. Send one ready unit to a new worker. Inspect the result and the actual worktree. Run the required checks there. Distinguish test failures from missing prerequisites. A report alone cannot establish success.
4. After checks pass, capture the change and send it to a new reviewer. Require independent inspection of the diff, callers, tests, and acceptance criteria. Request concrete blockers with locations, evidence, and gaps. A completed task is not a passing review.
5. Resolve each finding with evidence. Correct accepted defects within scope and budget. Apply an exact, decision-free fix directly under the dispatch rules; use a fresh worker for any other correction. Repeat checks and obtain fresh review of the corrected artifact and affected interactions. Stop on a repeated dispute without new evidence, incomplete coverage, or an exhausted limit. Never substitute self-review.
6. Recheck the snapshot. Only the parent may commit, subject to authorization and project policy. Stage only reviewed changes. Before commit, require the staged tree to equal the accepted snapshot tree. Stop on any mismatch. Check hooks before commit; stop if they could silently alter staged content. Require the committed tree to equal the same tree and record the SHA. Preserve worktrees. Do not push or merge.
7. Start the next dependent unit only after acceptance. Use the accepted revision as its base. If commits are forbidden, carry the verified cumulative snapshot forward and review the combined change.

Run the goal-level checks on the final artifact. Reopen affected checks and review on drift.
Report paths, revision, verification results, review coverage, unresolved risks, and remaining work separately.
