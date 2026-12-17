# OpenCode DeepSeek wave launch contract

Gangway can supervise one bounded Beads wave with native OpenCode specialist work while keeping the launching Codex turn quiet. The contract is Gangway-owned and does not edit any external project's OpenCode configuration.

## Orchestrator role

The reusable role lives in Gangway at `.opencode/agents/gangway-wave-orchestrator.md`:

- mode: `primary`
- model: `opencode-go/deepseek-v4.1-flash`
- coordinates dependency-aware native specialist work, independent review, repairs, integration checks, shared-resource serialization, and scoped authorized closures
- does not start per-worker Codex loops, recursive Gangway dispatches, or poll from the caller
- ends with one explicit `GANGWAY_WAVE_VERDICT` line

A project may expose this role through its own existing agent policy, or Gangway can select another installed agent whose current permissions are compatible with the wave. Gangway never changes another project's configuration or grants a route extra permissions.

## Example launch

Call `opencode_start_session` with a stable `requestID`, quiet `wait: false`, opt-in `orchestration: true`, and optional `notify: true`:

```json
{
  "prompt": "Run the assigned bounded Beads wave in this project. Coordinate native specialists, independent review, repairs, and integration checks. Commit scoped changes and close Beads issues only if authorized and verified. End with GANGWAY_WAVE_VERDICT as specified in the Gangway wave role.",
  "directory": "/path/to/project",
  "agent": "gangway-wave-orchestrator",
  "requestID": "wave-2026-12-17-bounded-beads",
  "wait": false,
  "orchestration": true,
  "notify": true,
  "specialists": ["cg-world", "cg-reviewer"]
}
```

The same arguments can be produced with `buildWaveLaunch` from `src/wave-launch.ts`. `wait` is always `false`; `notify` is optional but requires the stable `requestID` so one terminal or attention notification can be pushed exactly once. Callers without `notify` inspect the receipt with `opencode_status` / `opencode_result` and resume with `opencode_wait`; a quiet caller does not need to poll while waiting.

Optional `requiredDescendants` lists child session IDs that must settle in addition to every native descendant Gangway observes. `specialists` declares specialist agent IDs that the selected route must be allowed to delegate to.

## Route selection and project policy

Gangway evaluates the permissions already attached to available agents:

- **Delegating (wildcard)** — for example `slugineer` with no `subagent` denial. Gangway selects it when requested or when it is the compatible installed route.
- **Allowlisted** — for example `cg-producer`, which denies `subagent:*` and allows named specialists (`cg-world`, `cg-reviewer`, ...). Gangway selects it only when every required specialist is allowlisted, records the allowed specialist list in the receipt, and reports any missing specialist as a blocker.
- **Delegation-denied** — for example `comfyrv-producer`, which denies `subagent:*`. An explicit request for that route returns a `blocked` receipt with `sessionID: null` and the policy reason; Gangway does not bypass it or alter configuration. With no compatible installed route, auto-selection also returns a blocker.
- **Unverified** — when the host exposes no agent inventory, the receipt carries a warning instead of pretending capability was verified.

No external project configuration is written by Gangway. A project's existing agent definitions and permission allowlists/denials remain authoritative.

## Wave tracking and final result

With `orchestration: true` the durable operation tracks:

- parent idle/outcome evidence across multi-turn orchestration
- native descendant sessions (`session.created`, execution events, transcript/inventory reconciliation)
- descendant attention (permission/question needsInput) and failures/blockers
- the latest explicit verdict parsed from the final assistant response

Intermediate `session.idle` or `session.execution.succeeded` events do not finish the operation while descendants are pending. Success requires all required descendants to settle and a valid final success verdict emitted for the final parent state. Failure, blocked, input-required, invalid, and missing verdicts are surfaced without reporting success. A missing verdict keeps the wave active with `verdictState: "missing"`; an invalid verdict fails clearly when the parent is final after descendants settle.

The canonical final result line is:

```text
GANGWAY_WAVE_VERDICT: {"status":"succeeded","summary":"..."}
```

Accepted statuses: `succeeded`, `failed`, `blocked`, `input-required`. A fenced `gangway-wave-verdict` JSON block is also accepted.

State is persisted on the operation record and reconciled after reconnect or process restart. Optional Codex push uses the existing durable per-result/per-attention dedupe so replay, duplicate events, and restart reconciliation produce exactly one accepted terminal notification. Ordinary requests without `orchestration: true` keep one-turn idle behavior unchanged.

## Verification

The contract and tracker behavior are covered offline by `test/wave.test.ts`:

```sh
bun test test/wave.test.ts
bun test
```
