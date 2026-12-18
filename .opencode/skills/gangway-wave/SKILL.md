---
name: gangway-wave
description: Plan and dispatch a bounded, dependency-aware implementation wave to an OpenCode orchestrator through Gangway, with Beads tracking and explicit completion reporting.
metadata:
  short-description: Dispatch implementation waves through Gangway
---

# Gangway implementation waves

Use this skill when the user asks to start, dispatch, or continue a coordinated implementation wave through Gangway. The user chooses the scope and may specify commit, closure, clean-worktree, and notification expectations. Preserve those choices through dispatch and completion.

## Before dispatch

1. Read `bd prime`, the repository's `AGENTS.md`, and relevant Beads. Inspect accepted designs and plans. Resolve the wave into explicit issue IDs and order them by real dependencies. Keep adjacent out-of-scope work out.
2. Check the worktree and Bead states. Identify existing edits and untracked files. Preserve them. Never describe the tree as clean while any remain.
3. Set the orchestrator's authority explicitly. Bead closure, commits, external model calls, user data changes, and remote pushes require user authorization or applicable project instructions. Authorization to commit permits local commits, not remote pushes. A Gangway completion alert is not a Git push.
4. Call `mcp__gangway__opencode_start_session` once with the absolute project directory, unique stable requestID, selected model and suitable orchestrator agent. Use `wait:false`. Enable orchestration and Codex notification when requested. Include exact scope, prerequisites, sequencing, acceptance and verification, file conflict cautions, authorization limits, and blocker handling.
5. If launch outcome is uncertain, inspect the original requestID through Gangway status or delivery before retrying. Never launch a second request under a new ID until duplicate dispatch is ruled out.

## Orchestrator instructions

Ask the orchestrator to inspect and claim only in-scope Beads that are ready. It may delegate independent implementation to permitted native specialists, serialize shared-file changes, and request independent review. For each Bead, complete implementation, focused verification, review and evidence before closing. Repair review findings. Leave blocked Beads open with the specific blocker and continue independent work.

When the user requests a commit per Bead, commit each verified Bead separately. Inspect `git status` before work. Stage only scoped changes, include the Bead ID in the commit message, and inspect the remaining changes after each commit. Never reset, stash, discard or sweep unrelated changes into commits. Do not push or sync a remote without explicit user authorization.

For a clean-worktree requirement, count untracked files too. Before claiming completion, inspect `git status --short --untracked-files=all`. Preserve unrelated files. If they prevent a clean tree, do not delete or commit them without authorization. Report the exact paths and leave the clean condition unmet. Gangway may alert the user to a blocker, but the report must not claim the tree is clean.

## Gangway return

Keep the stable requestID and returned sessionID for any follow-up. If Gangway reports Codex notification is armed for a pending run, end the turn without polling or resubmitting. For fire-and-forget launches, report the requestID, sessionID and notification state, then yield.

At completion, distinguish done, blocked and failed Beads. State commits, tests, review, measured results, limitations and actual worktree status. Do not report a partial wave as complete. Require one valid `GANGWAY_WAVE_VERDICT` that matches the evidence. The Codex notification reports completion or attention and is separate from Git remote synchronization.
