// Opt-in wave orchestration tracking (gangway-o2q) and shared launch types.
//
// An ordinary OpenCode request is one turn: a trailing idle can complete it.
// A wave supervised by an orchestrator is multi-turn: native descendants can
// outlive an intermediate parent success/idle, and a parent can run again to
// report an explicit final verdict. This module owns the durable shape and the
// strict verdict parser; event handling and reconciliation live in tools.ts and
// execution-events.ts.

import type { NeedsInput } from "./attention"

export const WAVE_VERDICT_PREFIX = "GANGWAY_WAVE_VERDICT:"
export const WAVE_INPUT_FORM_ID = "wave-input-required"
export const WAVE_ROLE_AGENT_ID = "gangway-wave-orchestrator"
export const WAVE_ROLE_FILE = ".opencode/agents/gangway-wave-orchestrator.md"

export type WaveVerdictStatus = "succeeded" | "failed" | "blocked" | "input-required"

export interface WaveVerdict {
  status: WaveVerdictStatus
  rawStatus: string
  summary: string | null
  error: string | null
  messageID: string | null
  completedAt: number | null
}

export type WaveVerdictState = "missing" | "valid" | "invalid"

export interface WaveParentOutcome {
  outcome: string
  eventId: string | null
  created: number | null
}

export type WaveDescendantLifecycle =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "missing"

export interface WaveDescendantRecord {
  sessionID: string
  parentID: string | null
  depth: number
  state: WaveDescendantLifecycle
  settled: boolean
  outcome: string | null
  error: string | null
  startedAt: number | null
  settledAt: number | null
  idleAt: number | null
  lastActivityAt: number | null
  lastEventId: string | null
  lastEventCreated: number | null
  attention: NeedsInput | null
  updatedAt: number
}

export interface WaveLaunchState {
  agentId: string | null
  selection: string | null
  capability: string | null
  allowedSpecialists: string[] | null
  requiredSpecialists: string[]
  warning: string | null
}

export type WavePhase =
  | "running"
  | "settling"
  | "awaiting-verdict"
  | "input-required"
  | "blocked"
  | "failed"
  | "succeeded"

export interface WaveState {
  enabled: true
  phase: WavePhase
  // Explicit required descendants from the launch plus every native descendant
  // observed through session.created/execution events or reconciliation.
  requiredDescendants: string[]
  specialists: string[]
  launch: WaveLaunchState | null
  descendants: Record<string, WaveDescendantRecord>
  verdict: WaveVerdict | null
  verdictState: WaveVerdictState
  verdictError: string | null
  parentActive: boolean
  parentSettledAt: number | null
  parentIdleAt: number | null
  parentIdleEventId: string | null
  parentOutcome: string | null
  parentOutcomeEventId: string | null
  parentOutcomes: WaveParentOutcome[]
  latestDescendantSettledAt: number | null
  blockedReason: string | null
  processedEventIds: string[]
  seenAssistantID: string | null
  finalizedAt: number | null
  updatedAt: number
}

export function initialWaveState(input: {
  requiredDescendants?: readonly string[]
  specialists?: readonly string[]
  launch?: WaveLaunchState | null
  now?: number
} = {}): WaveState {
  const required = [...new Set((input.requiredDescendants ?? []).filter((id) => typeof id === "string" && id))]
  const specialists = [...new Set((input.specialists ?? []).filter((id) => typeof id === "string" && id))]
  return {
    enabled: true,
    phase: "running",
    requiredDescendants: required,
    specialists,
    launch: input.launch ?? null,
    descendants: {},
    verdict: null,
    verdictState: "missing",
    verdictError: null,
    parentActive: true,
    parentSettledAt: null,
    parentIdleAt: null,
    parentIdleEventId: null,
    parentOutcome: null,
    parentOutcomeEventId: null,
    parentOutcomes: [],
    latestDescendantSettledAt: null,
    blockedReason: null,
    processedEventIds: [],
    seenAssistantID: null,
    finalizedAt: null,
    updatedAt: input.now ?? Date.now(),
  }
}

const STATUS_ALIASES: Record<string, WaveVerdictStatus> = {
  succeeded: "succeeded",
  success: "succeeded",
  ok: "succeeded",
  passed: "succeeded",
  failed: "failed",
  failure: "failed",
  error: "failed",
  interrupted: "failed",
  blocked: "blocked",
  stuck: "blocked",
  "input-required": "input-required",
  input_required: "input-required",
  "needs-input": "input-required",
  needs_input: "input-required",
  needsinput: "input-required",
  question: "input-required",
}

export interface WaveVerdictParse {
  state: WaveVerdictState
  verdict: WaveVerdict | null
  error: string | null
}

function bounded(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text) return null
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text
}

function balancedObject(text: string, start: number): string | null {
  const open = text.indexOf("{", start)
  if (open < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = open; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === "\"") inString = false
      continue
    }
    if (char === "\"") {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(open, index + 1)
    }
  }
  return null
}

interface VerdictLocation {
  marker: number
  bodyStart: number
  end: number
}

function lastVerdictLocation(text: string): VerdictLocation | null {
  let best: VerdictLocation | null = null
  let from = 0
  while (true) {
    const marker = text.indexOf(WAVE_VERDICT_PREFIX, from)
    if (marker < 0) break
    const end = text.indexOf("\n", marker)
    best = {
      marker,
      bodyStart: marker + WAVE_VERDICT_PREFIX.length,
      end: end < 0 ? text.length : end,
    }
    from = marker + WAVE_VERDICT_PREFIX.length
  }
  const fence = /```(?:gangway-wave-verdict|gangway_wave_verdict)\s*\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fence.exec(text))) {
    if (!best || match.index > best.marker) {
      const bodyStart = match.index + match[0].indexOf(match[1])
      best = { marker: match.index, bodyStart, end: bodyStart + match[1].length }
    }
  }
  return best
}

/**
 * Parse the final assistant response for an explicit verdict marker. The
 * canonical marker is a single line:
 *   GANGWAY_WAVE_VERDICT: {"status":"succeeded","summary":"..."}
 * A fenced `gangway-wave-verdict` JSON block is also accepted. No marker means
 * an intermediate/missing verdict; malformed marker content is invalid.
 */
export function parseWaveVerdict(text: string | null | undefined): WaveVerdictParse {
  if (typeof text !== "string" || !text.trim()) {
    return { state: "missing", verdict: null, error: null }
  }
  const location = lastVerdictLocation(text)
  if (!location) return { state: "missing", verdict: null, error: null }
  const bodyRegion = text.slice(location.bodyStart, location.end).trim()
  const jsonText = balancedObject(bodyRegion, 0) ?? balancedObject(text, location.bodyStart)
  if (!jsonText) {
    return {
      state: "invalid",
      verdict: null,
      error: "verdict marker does not contain a JSON object",
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(jsonText)
  } catch {
    return {
      state: "invalid",
      verdict: null,
      error: "verdict JSON is malformed",
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "invalid", verdict: null, error: "verdict must be a JSON object" }
  }
  const object = raw as Record<string, unknown>
  if (typeof object.status !== "string" || !object.status.trim()) {
    return { state: "invalid", verdict: null, error: 'verdict requires a string "status"' }
  }
  const rawStatus = object.status.trim()
  const status = STATUS_ALIASES[rawStatus.toLowerCase()]
  if (!status) {
    return {
      state: "invalid",
      verdict: null,
      error: `unknown verdict status "${bounded(rawStatus, 80) ?? "?"}"`,
    }
  }
  if (object.summary !== undefined && object.summary !== null && typeof object.summary !== "string") {
    return { state: "invalid", verdict: null, error: 'verdict "summary" must be a string' }
  }
  if (object.error !== undefined && object.error !== null && typeof object.error !== "string") {
    return { state: "invalid", verdict: null, error: 'verdict "error" must be a string' }
  }
  return {
    state: "valid",
    verdict: {
      status,
      rawStatus,
      summary: bounded(object.summary, 2_000),
      error: bounded(object.error, 2_000),
      messageID: null,
      completedAt: null,
    },
    error: null,
  }
}

export function waveInputRequiredAttention(verdict: WaveVerdict): NeedsInput {
  const detail = verdict.summary ?? verdict.error ?? "Wave requires input before it can finish."
  return {
    kind: "question",
    requests: [],
    forms: [{
      id: WAVE_INPUT_FORM_ID,
      sourceEventID: "wave:verdict:input-required",
      title: bounded(detail, 500),
    }],
  }
}

export function waveDescendantRecord(input: {
  sessionID: string
  parentID?: string | null
  depth?: number
  state?: WaveDescendantLifecycle
  now?: number
  lastEventId?: string | null
  lastEventCreated?: number | null
}): WaveDescendantRecord {
  const now = input.now ?? Date.now()
  return {
    sessionID: input.sessionID,
    parentID: input.parentID ?? null,
    depth: input.depth ?? 1,
    state: input.state ?? "pending",
    settled: false,
    outcome: null,
    error: null,
    startedAt: input.state === "running" ? input.lastEventCreated ?? now : null,
    settledAt: null,
    idleAt: null,
    lastActivityAt: now,
    lastEventId: input.lastEventId ?? null,
    lastEventCreated: input.lastEventCreated ?? null,
    attention: null,
    updatedAt: now,
  }
}

export function waveDescendantList(wave: WaveState | null | undefined): WaveDescendantRecord[] {
  if (!wave?.descendants) return []
  return Object.values(wave.descendants).sort((a, b) =>
    a.sessionID.localeCompare(b.sessionID),
  )
}

export function pendingWaveDescendants(wave: WaveState): string[] {
  const pending = new Set<string>()
  for (const descendant of Object.values(wave.descendants)) {
    if (!descendant.settled) pending.add(descendant.sessionID)
  }
  for (const required of wave.requiredDescendants) {
    const descendant = wave.descendants[required]
    if (!descendant || !descendant.settled) pending.add(required)
  }
  // A required parent session is never its own child.
  return [...pending].sort()
}

export function computeLatestDescendantSettledAt(wave: WaveState): number | null {
  let latest: number | null = null
  for (const descendant of Object.values(wave.descendants)) {
    if (!descendant.settled || descendant.settledAt == null) continue
    latest = latest == null ? descendant.settledAt : Math.max(latest, descendant.settledAt)
  }
  wave.latestDescendantSettledAt = latest
  return latest
}


export interface WaveSummary {
  enabled: true
  phase: WavePhase
  verdictState: WaveVerdictState
  verdict: {
    status: WaveVerdictStatus
    rawStatus: string
    summary: string | null
    error: string | null
    messageID: string | null
    completedAt: number | null
  } | null
  verdictError: string | null
  requiredDescendants: string[]
  specialists: string[]
  pendingDescendants: string[]
  settledDescendants: number
  failedDescendants: string[]
  totalDescendants: number
  latestDescendantSettledAt: number | null
  parentActive: boolean
  parentSettledAt: number | null
  parentIdleAt: number | null
  parentOutcome: string | null
  parentOutcomes: WaveParentOutcome[]
  blockedReason: string | null
  launch: WaveLaunchState | null
  descendants: Array<{
    sessionID: string
    parentID: string | null
    depth: number
    state: WaveDescendantLifecycle
    settled: boolean
    outcome: string | null
    error: string | null
    startedAt: number | null
    settledAt: number | null
    idleAt: number | null
    attention: NeedsInput | null
  }>
}

export function summarizeWave(wave: WaveState | null | undefined): WaveSummary | null {
  if (!wave) return null
  const descendants = waveDescendantList(wave)
  return {
    enabled: true,
    phase: wave.phase,
    verdictState: wave.verdictState,
    verdict: wave.verdict ? { ...wave.verdict } : null,
    verdictError: wave.verdictError,
    requiredDescendants: [...wave.requiredDescendants],
    specialists: [...wave.specialists],
    pendingDescendants: pendingWaveDescendants(wave),
    settledDescendants: descendants.filter((descendant) => descendant.settled).length,
    failedDescendants: descendants
      .filter((descendant) => descendant.settled && (descendant.outcome === "failed" || descendant.outcome === "interrupted"))
      .map((descendant) => descendant.sessionID),
    totalDescendants: descendants.length,
    latestDescendantSettledAt: wave.latestDescendantSettledAt,
    parentActive: wave.parentActive,
    parentSettledAt: wave.parentSettledAt,
    parentIdleAt: wave.parentIdleAt,
    parentOutcome: wave.parentOutcome,
    parentOutcomes: wave.parentOutcomes.map((outcome) => ({ ...outcome })),
    blockedReason: wave.blockedReason,
    launch: wave.launch ? { ...wave.launch, allowedSpecialists: wave.launch.allowedSpecialists ? [...wave.launch.allowedSpecialists] : null, requiredSpecialists: [...wave.launch.requiredSpecialists] } : null,
    descendants: descendants.map((descendant) => ({
      sessionID: descendant.sessionID,
      parentID: descendant.parentID,
      depth: descendant.depth,
      state: descendant.state,
      settled: descendant.settled,
      outcome: descendant.outcome,
      error: descendant.error,
      startedAt: descendant.startedAt,
      settledAt: descendant.settledAt,
      idleAt: descendant.idleAt,
      attention: descendant.attention,
    })),
  }
}
