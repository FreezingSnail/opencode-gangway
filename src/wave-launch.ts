// Reusable Gangway launch contract for one bounded OpenCode DeepSeek wave
// (gangway-8gn).
//
// The contract never edits project/global OpenCode configuration and never
// grants itself extra delegation. It evaluates the permissions already
// attached to available agents, chooses a compatible route when one exists,
// and reports missing capabilities as a blocker instead of bypassing policy.

import { WAVE_ROLE_AGENT_ID } from "./wave"

export type PermissionEffect = "allow" | "deny" | "ask"

export interface AgentPermissionRule {
  action: string
  resource: string
  effect: PermissionEffect
}

export interface AgentDescriptor {
  id?: string
  agentID?: string
  name?: string
  mode?: string
  hidden?: boolean
  disabled?: boolean
  permissions?: unknown
  permission?: unknown
}

export type DelegationCapabilityKind = "wildcard" | "allowlist" | "denied" | "unknown"

export interface DelegationCapability {
  kind: DelegationCapabilityKind
  canDelegate: boolean
  canDelegateAny: boolean
  allowedSpecialists: string[] | null
  rules: AgentPermissionRule[]
  detail: string
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function effectOf(value: unknown): PermissionEffect | null {
  if (value === "allow" || value === true) return "allow"
  if (value === "deny" || value === false) return "deny"
  if (value === "ask") return "ask"
  return null
}

/** Normalize runtime `permissions` arrays and config-style `permission` maps. */
export function agentPermissionRules(agent: AgentDescriptor): AgentPermissionRule[] {
  const rules: AgentPermissionRule[] = []
  const array = Array.isArray(agent.permissions) ? agent.permissions : []
  for (const entry of array) {
    const rule = objectOf(entry)
    if (!rule || typeof rule.action !== "string" || typeof rule.resource !== "string") continue
    const effect = effectOf(rule.effect)
    if (!effect) continue
    rules.push({ action: rule.action, resource: rule.resource, effect })
  }
  if (rules.length > 0) return rules

  const map = objectOf(agent.permission)
  const subagent = map?.subagent
  if (subagent !== undefined) {
    const direct = effectOf(subagent)
    if (direct) {
      rules.push({ action: "subagent", resource: "*", effect: direct })
    } else {
      const resources = objectOf(subagent)
      if (resources) {
        for (const [resource, value] of Object.entries(resources)) {
          const effect = effectOf(value)
          if (effect) rules.push({ action: "subagent", resource, effect })
        }
      }
    }
  }
  return rules
}

function globMatch(pattern: string, value: string): boolean {
  if (pattern === "*" || pattern === "**") return true
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`).test(value)
}

export function subagentEffect(rules: readonly AgentPermissionRule[], specialist: string): PermissionEffect {
  let effect: PermissionEffect = "allow"
  for (const rule of rules) {
    if (rule.action !== "subagent" && rule.action !== "*") continue
    if (!globMatch(rule.resource, specialist)) continue
    effect = rule.effect
  }
  return effect
}

export function evaluateDelegation(agent: AgentDescriptor): DelegationCapability {
  const rules = agentPermissionRules(agent)
  const synthetic = "__gangway_unlisted_specialist__"
  const wildcardEffect = subagentEffect(rules, synthetic)
  if (wildcardEffect === "allow") {
    return {
      kind: rules.length === 0 ? "wildcard" : "wildcard",
      canDelegate: true,
      canDelegateAny: true,
      allowedSpecialists: null,
      rules,
      detail: rules.length === 0
        ? "no subagent restriction; delegation is allowed"
        : "subagent permissions allow unlisted specialists",
    }
  }
  const allowed = new Set<string>()
  for (const rule of rules) {
    if ((rule.action !== "subagent" && rule.action !== "*") || rule.effect !== "allow") continue
    if (rule.resource === "*" || rule.resource === "**" || rule.resource.includes("*")) continue
    if (subagentEffect(rules, rule.resource) === "allow") allowed.add(rule.resource)
  }
  const allowedSpecialists = [...allowed].sort()
  if (allowedSpecialists.length > 0 && wildcardEffect !== "ask") {
    return {
      kind: "allowlist",
      canDelegate: true,
      canDelegateAny: false,
      allowedSpecialists,
      rules,
      detail: `subagent allowlist: ${allowedSpecialists.join(", ")}`,
    }
  }
  if (wildcardEffect === "ask") {
    return {
      kind: "denied",
      canDelegate: false,
      canDelegateAny: false,
      allowedSpecialists: allowedSpecialists.length ? allowedSpecialists : null,
      rules,
      detail: "subagent delegation requires approval and is not compatible with an unattended wave",
    }
  }
  if (allowedSpecialists.length > 0) {
    return {
      kind: "allowlist",
      canDelegate: true,
      canDelegateAny: false,
      allowedSpecialists,
      rules,
      detail: `subagent allowlist: ${allowedSpecialists.join(", ")}`,
    }
  }
  return {
    kind: "denied",
    canDelegate: false,
    canDelegateAny: false,
    allowedSpecialists: null,
    rules,
    detail: "subagent delegation is denied by the agent permissions",
  }
}

function agentIdOf(agent: AgentDescriptor): string | null {
  if (typeof agent.id === "string" && agent.id) return agent.id
  if (typeof agent.agentID === "string" && agent.agentID) return agent.agentID
  return null
}

function agentFromRaw(raw: unknown): AgentDescriptor | null {
  const item = objectOf(raw)
  if (!item) return null
  if (typeof item.id !== "string" && typeof item.agentID !== "string") return null
  return item as AgentDescriptor
}

export function normalizeAgentList(raw: unknown): AgentDescriptor[] {
  if (Array.isArray(raw)) {
    return raw.map(agentFromRaw).filter((agent): agent is AgentDescriptor => agent !== null)
  }
  const object = objectOf(raw)
  if (Array.isArray(object?.data)) return normalizeAgentList(object.data)
  if (Array.isArray(object?.agents)) return normalizeAgentList(object.agents)
  if (object) {
    return Object.entries(object)
      .map(([id, value]) => {
        const item = objectOf(value)
        if (!item) return null
        return { ...item, id: typeof item.id === "string" ? item.id : id } as AgentDescriptor
      })
      .filter((agent): agent is AgentDescriptor => agent !== null)
  }
  return []
}

export interface WaveRouteCandidate {
  agentId: string
  name: string | null
  mode: string | null
  capability: DelegationCapabilityKind
  canDelegate: boolean
  allowedSpecialists: string[] | null
  missingSpecialists: string[]
  compatible: boolean
  reasons: string[]
}

export interface WaveRouteRequest {
  agents: readonly AgentDescriptor[] | null | undefined
  requestedAgent?: string | null
  requiredSpecialists?: readonly string[]
  preferredAgent?: string | null
}

export interface WaveRouteDecision {
  status: "ready" | "blocked" | "unverified"
  agentId: string | null
  selection: "requested" | "preferred" | "role" | "compatible" | "none" | "unverified"
  capability: DelegationCapabilityKind
  allowedSpecialists: string[] | null
  requiredSpecialists: string[]
  missingSpecialists: string[]
  error: string | null
  warning: string | null
  candidates: WaveRouteCandidate[]
}

function candidateFor(agent: AgentDescriptor, required: string[]): WaveRouteCandidate {
  const id = agentIdOf(agent) ?? "?"
  const capability = evaluateDelegation(agent)
  const missing = required.filter((specialist) => subagentEffect(capability.rules, specialist) !== "allow")
  const reasons: string[] = []
  if (capability.kind === "unknown") reasons.push("capability-unknown")
  if (!capability.canDelegate) reasons.push("delegation-denied")
  if (missing.length > 0) reasons.push(`specialist-not-allowed:${missing.join(",")}`)
  const compatible = capability.canDelegate && missing.length === 0
  return {
    agentId: id,
    name: typeof agent.name === "string" ? agent.name : null,
    mode: typeof agent.mode === "string" ? agent.mode : null,
    capability: capability.kind,
    canDelegate: capability.canDelegate,
    allowedSpecialists: capability.allowedSpecialists,
    missingSpecialists: missing,
    compatible,
    reasons,
  }
}

function blocked(
  requested: string | null,
  required: string[],
  candidates: WaveRouteCandidate[],
  error: string,
  missing: string[] = [],
): WaveRouteDecision {
  const named = requested ? candidates.find((candidate) => candidate.agentId === requested) : undefined
  return {
    status: "blocked",
    agentId: null,
    selection: "none",
    capability: named?.capability ?? "unknown",
    allowedSpecialists: named?.allowedSpecialists ?? null,
    requiredSpecialists: required,
    missingSpecialists: named ? named.missingSpecialists : missing,
    error,
    warning: null,
    candidates,
  }
}

/**
 * Select a route compatible with the wave's required specialists. An explicit
 * agent is never overridden; an incompatible explicit route is a blocker.
 * Auto-selection prefers the Gangway-owned role, then a preferred agent, then
 * the first policy-compatible available agent.
 */
export function selectWaveRoute(input: WaveRouteRequest): WaveRouteDecision {
  const required = [...new Set((input.requiredSpecialists ?? []).filter((id) => typeof id === "string" && id))]
  const requested = typeof input.requestedAgent === "string" && input.requestedAgent
    ? input.requestedAgent
    : null
  if (!input.agents) {
    return {
      status: "unverified",
      agentId: requested,
      selection: "unverified",
      capability: "unknown",
      allowedSpecialists: null,
      requiredSpecialists: required,
      missingSpecialists: [],
      error: null,
      warning: requested
        ? `Agent list is unavailable; permissions for "${requested}" could not be verified.`
        : "Agent list is unavailable; delegation capability could not be verified.",
      candidates: [],
    }
  }
  const descriptors = input.agents.filter((agent) => !agent.disabled)
  const candidates = descriptors.map((agent) => candidateFor(agent, required))

  if (requested) {
    const candidate = candidates.find((item) => item.agentId === requested)
    if (!candidate) {
      return blocked(
        requested,
        required,
        candidates,
        `Requested wave agent "${requested}" is not available in this project.`,
      )
    }
    const capability = evaluateDelegation(descriptors.find((agent) => agentIdOf(agent) === requested)!)
    if (!candidate.compatible) {
      const error = capability.kind === "denied"
        ? `Agent "${requested}" cannot delegate subagents (${capability.detail}); select a policy-compatible route or keep this wave blocked.`
        : `Agent "${requested}" is missing required specialist capability: ${candidate.missingSpecialists.join(", ")}.`
      return blocked(requested, required, candidates, error, candidate.missingSpecialists)
    }
    return {
      status: "ready",
      agentId: requested,
      selection: "requested",
      capability: capability.kind,
      allowedSpecialists: capability.allowedSpecialists,
      requiredSpecialists: required,
      missingSpecialists: [],
      error: null,
      warning: null,
      candidates,
    }
  }

  const prefer = [
    WAVE_ROLE_AGENT_ID,
    typeof input.preferredAgent === "string" && input.preferredAgent ? input.preferredAgent : null,
  ].filter((id): id is string => Boolean(id))
  for (const id of prefer) {
    const candidate = candidates.find((item) => item.agentId === id)
    if (!candidate?.compatible) continue
    return {
      status: "ready",
      agentId: candidate.agentId,
      selection: id === WAVE_ROLE_AGENT_ID ? "role" : "preferred",
      capability: candidate.capability,
      allowedSpecialists: candidate.allowedSpecialists,
      requiredSpecialists: required,
      missingSpecialists: [],
      error: null,
      warning: null,
      candidates,
    }
  }
  const compatible = candidates.find((candidate) => candidate.compatible)
  if (compatible) {
    return {
      status: "ready",
      agentId: compatible.agentId,
      selection: "compatible",
      capability: compatible.capability,
      allowedSpecialists: compatible.allowedSpecialists,
      requiredSpecialists: required,
      missingSpecialists: [],
      error: null,
      warning: null,
      candidates,
    }
  }
  const detail = candidates.length === 0
    ? "No OpenCode agents are available to supervise the wave."
    : candidates.map((candidate) => `${candidate.agentId}: ${candidate.reasons.join(", ") || "incompatible"}`).join("; ")
  return blocked(
    null,
    required,
    candidates,
    `No policy-compatible wave orchestrator route is available (${detail}).`,
    required,
  )
}

export interface WaveLaunchInput {
  requestID: string
  prompt: string
  directory?: string
  agent?: string
  title?: string
  notify?: boolean
  specialists?: readonly string[]
  requiredDescendants?: readonly string[]
}

export interface WaveLaunchArguments {
  prompt: string
  requestID: string
  wait: false
  orchestration: true
  directory?: string
  agent?: string
  title?: string
  notify?: true
  specialists?: string[]
  requiredDescendants?: string[]
}

/**
 * Build the stable launch arguments documented for one bounded wave. The
 * requestID is caller-stable; wait is always false so the launch stays quiet,
 * and notification is optional but requires the same requestID.
 */
export function buildWaveLaunch(input: WaveLaunchInput): WaveLaunchArguments {
  const requestID = typeof input.requestID === "string" ? input.requestID.trim() : ""
  if (!requestID) throw new Error("wave launch requires a stable non-empty requestID")
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : ""
  if (!prompt) throw new Error("wave launch requires a prompt")
  const specialists = [...new Set((input.specialists ?? []).filter((id) => typeof id === "string" && id))]
  const requiredDescendants = [...new Set(
    (input.requiredDescendants ?? []).filter((id) => typeof id === "string" && id),
  )]
  return {
    prompt,
    requestID,
    wait: false,
    orchestration: true,
    ...(typeof input.directory === "string" && input.directory ? { directory: input.directory } : {}),
    ...(typeof input.agent === "string" && input.agent ? { agent: input.agent } : {}),
    ...(typeof input.title === "string" && input.title ? { title: input.title } : {}),
    ...(input.notify === true ? { notify: true } : {}),
    ...(specialists.length > 0 ? { specialists } : {}),
    ...(requiredDescendants.length > 0 ? { requiredDescendants } : {}),
  }
}

export function waveBlockedReply(
  requestID: string,
  decision: WaveRouteDecision,
  directory?: string | null,
) {
  return {
    requestID,
    sessionID: null,
    state: "blocked",
    status: "blocked",
    error: decision.error ?? "wave route is blocked by project policy",
    ...(directory ? { directory } : {}),
    wave: {
      enabled: true,
      routed: false,
      route: decision,
    },
  }
}
