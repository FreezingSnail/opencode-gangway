# Gangway

Run OpenCode sessions from a local MCP client.

## Install

Install Bun and OpenCode, then run `bun install` in the Gangway checkout.
Add Gangway to `~/.config/opencode/opencode.jsonc`.

```jsonc
{
  "plugins": [
    { "package": "/absolute/path/to/gangway", "options": { "port": 4787 } }
  ]
}
```

Use the checkout directory as the package path. Run `opencode reload` and open a project.
Register `http://127.0.0.1:4787/mcp` as a Streamable HTTP MCP server.

```sh
# Codex
codex mcp add gangway --url http://127.0.0.1:4787/mcp

# Claude Code
claude mcp add --transport http gangway http://127.0.0.1:4787/mcp
```

Call `opencode_ping` to check the endpoint.

## Use

1. Call `opencode_start_session` with `prompt`, `directory`, and a stable `requestID`. Keep the returned IDs.
2. Follow with `opencode_wait` using the same IDs, or `opencode_status` with `requestID` and `reconcile: true`. The default wait budget is 45 seconds. The run continues after a timeout.
3. If `needsInput` is set, answer in OpenCode and resume waiting. Read the output with `opencode_result`.

Keep one run per session. Use `opencode_prompt` with a new `requestID` for a follow-up.
After a timeout or unknown outcome, inspect the existing request before retrying. If the session ID is missing, use `opencode_delivery` with the request ID alone.
Use `opencode_list` to find sessions and `opencode_interrupt` to stop a run.

In OpenCode, use `/gangway` or `Ctrl+X D` to open the session panel. Press `1` for active runs here, `2` for active runs everywhere, or `3` for history. Press `Enter` to open a session.

### Codex push

Add `"codexDelivery": true` to the Gangway plugin options and run `opencode reload`.
Connect the Codex TUI to the shared local App Server with `codex --remote unix://`.

Dispatch with `requestID`, `notify: true`, and `wait: false`. If a pending run returns `notify.state: "armed"`, end the turn without polling. Otherwise use the wait flow above.

Gangway pushes new input requests and the terminal result. Answer input requests in OpenCode. If a worker's result goes to its parent, the parent resumes the same worker with a native subagent follow-up.

If a push is missing, inspect with `opencode_delivery` and read the result with `opencode_result`. Use `action: "deliver"` for a result with no prior attempt or `action: "retry"` after a preflight failure.

### Bounded DeepSeek waves

For multi-turn orchestration with native subagents, launch with a stable `requestID`, `wait: false`, and `orchestration: true` (optionally `notify: true`). Gangway keeps the operation active until outstanding native descendants settle and the final response contains an explicit `GANGWAY_WAVE_VERDICT` result. See [docs/wave-launch.md](docs/wave-launch.md) for the reusable `.opencode/agents/gangway-wave-orchestrator.md` role, policy-compatible route selection, and the launch contract.

## Example workflow: Astra plans, Luna hands off

This workflow uses one Codex thread with two models. Astra plans bounded waves, then you switch to Luna to dispatch each wave through the `gangway-wave` handoff skill. OpenCode orchestrates and implements the wave, then Gangway pings the Codex thread when the wave is ready for review or blocks.

Prerequisites:

- Enable `"codexDelivery": true` in the Gangway plugin options and connect the Codex TUI with `codex --remote unix://`, as in [Codex push](#codex-push).
- Install the handoff skill by copying `.opencode/skills/gangway-wave/SKILL.md` to `~/.codex/skills/gangway-wave/SKILL.md` (or your client's skill directory).
- Have the wave's Beads issues, accepted design, acceptance criteria, and verification commands ready.

1. **Astra plans the wave.** In Codex with Astra, decompose the work into dependency-ordered waves and identify the exact issue IDs in each wave. Keep adjacent out-of-scope work out, and decide what the orchestrator may commit, close, or leave for you.
2. **Switch to Luna.** Switch the Codex thread's model to Luna, then invoke the handoff skill with the wave scope (for example `$gangway-wave`). Luna reads `bd prime`, `AGENTS.md`, and the relevant Beads before dispatching.
3. **Luna hands off to OpenCode once.** The skill calls `opencode_start_session` with the absolute `directory`, a unique stable `requestID`, `wait: false`, `orchestration: true`, `notify: true`, and the compatible orchestrator agent:

   ```json
   {
     "prompt": "Run wave 1 for issues gangway-abc and gangway-def in dependency order. Delegate to native specialists, verify acceptance, request independent review, commit verified issues only if authorized, and end with GANGWAY_WAVE_VERDICT.",
     "directory": "/absolute/path/to/project",
     "agent": "gangway-wave-orchestrator",
     "requestID": "wave-2026-12-18-1",
     "wait": false,
     "orchestration": true,
     "notify": true,
     "specialists": ["slugineer-worker", "slugineer-reviewer"]
   }
   ```

   Include exact scope, prerequisites, sequencing, file-conflict cautions, acceptance and verification, authorization limits, and blocker handling in the prompt. Use specialist IDs allowed by the project's agent policy.
4. **Let OpenCode run.** The orchestrator claims only ready in-scope Beads, delegates implementation and fresh independent review to permitted native specialists, repairs findings, runs integration checks, and closes or commits only what is authorized. It ends with one `GANGWAY_WAVE_VERDICT` line (`succeeded`, `failed`, `blocked`, or `input-required`).
5. **Wait for the Codex ping.** When the receipt reports `notify.state: "armed"`, Luna ends the turn without polling or resubmitting. Gangway pushes the terminal result or an `needsInput` attention event to the Codex thread. Answer input requests in OpenCode. If the push is missing, inspect the original `requestID` with `opencode_delivery` and read the result with `opencode_result`; do not launch a duplicate request under a new ID.
6. **Start the next wave.** On `succeeded`, review the reported commits, tests, review evidence, and worktree status in Codex, then have Luna dispatch the next wave with a new stable `requestID` and the next ready issue IDs. On `blocked` or `failed`, resolve the blocker or leave the issues open before dispatching dependent work. A Gangway completion notification is not a Git push.
