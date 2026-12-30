# Dispatch one assignment

This reference describes the Pi crew tool. The caller owns scope, verification, acceptance, and permissions.
Resolve all paths before dispatch. Each new member starts without the parent conversation.

## Preflight

- Choose a finite deadline for each assignment. Pass it as `deadline_seconds` on `open` or `ask`. Crew sends one reminder only if the task is still unsettled when it checks after the deadline. Do not start a separate timer. If the crew schema lacks `deadline_seconds`, agree on a recovery check with the user.
- Require a Herdr pane, a current Pi integration (`herdr integration status`), and the crew tool.
- Call `crew action=roles` with project trust off. Inspect the effective global role files in `~/.pi/agent/crew/roles/`, including duplicate names.
- Require a worker with `read,bash,edit,write,grep,find,ls` and a reviewer with `read,grep,find,ls`. Check the prompt for compatible duties. Require no skill preloads. Crew adds `crew_submit_result`.
- Stop before edits on missing or incompatible roles, permissions, or required references. Do not fall back to an unrestricted member. Tool selection is not an OS sandbox. Check ambient extensions and MCP exposure against the requested restrictions.
- Record the source repository root, approved base SHA, branch and `git status --porcelain=v1 -uall`. Resolve uncommitted inputs first. A new worktree starts from a Git ref, not the caller's working files.

## Open

Use a new member and task ID for each attempt. Use unique lowercase names like `a7-worker-1` and `a7-review-1`.
Use `kind: "pi"`, `trust: false`, and file mode (omit `inline`). For local assignments, pass `mcp: false` on every open unless the caller explicitly requires authorized MCP access. Check that the crew schema supports `mcp` and the child Pi lists `--no-mcp` in `pi --help`. Stop if required restrictions cannot be met. This disables built-in MCP, not independent clients or shell networking. If a model is required, pass its exact `provider/id` as `model` on every open. Stop on failure; never retry on defaults.
Give the task a complete goal, acceptance criteria, exclusions, allowed paths, checks, forbidden actions and report requirements.
Put absolute plan, reference and evidence paths in `context`. Never forward task tokens, transcripts or another member's raw brief.

- **Worker:** `action: "open"`, `role: "worker"`, `cwd` set to the source Git root, `worktree: true`, unique branch, and approved `base`. Send the first task on open. Require tests and a report of paths, commands, observations and gaps. Reserve commits and delegation for the parent. Record the returned worktree path and branch.
- **Reviewer:** use another `open` with `role: "reviewer"`, `cwd` set to the returned worker path, and `worktree: false`. Require no active writer. Supply the fixed snapshot, intent, decided tradeoffs, connected contracts, actual check results and gaps, not the author's conclusions. Reviewers cannot run Git or tests with this role.
- **Direct correction:** the parent may edit the worktree itself if the finding gives an exact fix, the edit stays in the allowed paths, and no decision is open. Require no active writer. Repeat the checks, capture a new snapshot, and open a new reviewer. Give that reviewer the previous snapshot and the accepted finding so it can concentrate on the correction and affected interactions.
- **Other correction or continuation:** start a new worker session. Where allowed, open a tab in the preserved worktree with no other writer. If a new worktree is mandatory, open it without a task at the recorded base. Restore only the verified owned change, including new files and modes. Compare against the snapshot before the first `ask` on that unused session. Stop on mismatch or unsafe transfer. A new task ID on a used member does not reset context.

## Wait and collect

Wait for the completion notification. Do not poll. Use `batch` only for authorized independent parallel assignments.
On completion call `collect` once. Leave `retain` off to close the pane and preserve the worktree.
Read `result` by `task_id`. Request a `section` only if the result exceeds the size limit. Inspect the actual artifacts.
On a deadline reminder, check `status`, `trace`, and the expected result file once. An idle member without its result may never notify. If the member settled and its expected result exists, use the normal `collect` step once when host rules permit collection without a notification. Continue only on confirmed collection. If the host requires a notification, report that recovery restriction. For active, pending, missing or uncertain results, report the observed state and pause. Do not poll or retry.
Stop on an operational blocker, missing result, lost member, failed cleanup, or incomplete review. Preserve evidence. Never send approval keys or force removal.
Return a complete review with findings to the parent for disposition and any authorized corrections. Keep acceptance pending.

## Capture the review target

Keep each snapshot outside the worktree. Resolve [snapshot.sh](../scripts/snapshot.sh) to an absolute path, then run:

```sh
<snapshot.sh> <worktree> <new-output-directory>
```

It records `head`, `branch`, `status`, `index.diff`, `tree`, and `change.diff`. `change.diff` is the full change from HEAD, with new files and modes. `tree` is the Git tree ID of that state. The script does not change the repository.

- Stop on a `head` or `branch` that differs from the approved base and branch.
- Check `status` and `change.diff` for out-of-scope changes, secrets and unsupported artifacts before sharing. Ignored files and changes inside submodules are not captured. Check them separately when they matter.
- After review and before acceptance, capture again and run `diff -r` on both directories. Stop on any difference.
- Before commit, stage the reviewed paths and require `git write-tree` to equal `tree`. After commit, require `git rev-parse 'HEAD^{tree}'` to equal `tree`.

Stop on incomplete evidence or drift.

## Remove a worktree

Keep the worktree until its code is safe and its removal is authorized. Then run the command that `collect` printed. If it printed none, run `git worktree remove <path>` and `git branch -d <branch>` from the source repository. Never add `--force` or `-D`.
