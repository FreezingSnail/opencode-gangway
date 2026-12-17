import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { startMcpServer, type McpServerHandle } from "../src/mcp"
import { recordExecutionEvent, startExecutionMonitor, type EventStream } from "../src/execution-events"
import { loadOperation, saveOperation, type Ctx, type OperationRecord } from "../src/tools"
import { deliverRecordedOperation, type DeliveryTransport, type DeliveryPayload } from "../src/codex-delivery"
import { parseWaveVerdict } from "../src/wave"
import { buildWaveLaunch, evaluateDelegation, selectWaveRoute } from "../src/wave-launch"

// Offline wave orchestration and launch-contract regression tests (gangway-o2q,
// gangway-8gn). No provider, network or real OpenCode service is used.

interface FakeMessage {
  type: string
  id?: string
  content?: Array<{ type: string; text: string }>
  time?: { created?: number; completed?: number }
  outcome?: string
  error?: unknown
  finish?: string
  model?: unknown
  cost?: unknown
  tokens?: unknown
  [key: string]: unknown
}

interface FakeSession {
  id: string
  parentID?: string
  messages: FakeMessage[]
  outcome: string | null
  idleAt: number | null
  updatedAt: number
}

class MemoryStorage {
  readonly map = new Map<string, unknown>()
  async set(key: string, value: unknown): Promise<void> {
    this.map.set(key, JSON.parse(JSON.stringify(value)))
  }
  async get(key: string): Promise<unknown> {
    if (!this.map.has(key)) return null
    return JSON.parse(JSON.stringify(this.map.get(key)))
  }
  async scan(input: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: Array<{ key: string; value: unknown }>
    next?: string
  }> {
    const keys = [...this.map.keys()].filter((key) => key.startsWith(input.prefix)).sort()
    const start = input.after ? keys.indexOf(input.after) + 1 : 0
    const page = keys.slice(start, start + (input.limit ?? 100))
    return {
      entries: page.map((key) => ({ key, value: JSON.parse(JSON.stringify(this.map.get(key))) })),
      ...(start + page.length < keys.length && page.length > 0
        ? { next: page[page.length - 1] }
        : {}),
    }
  }
}

class WaveBackend {
  readonly storage = new MemoryStorage()
  readonly sessions = new Map<string, FakeSession>()
  readonly prompts: Array<{ sessionID: string; text: string }> = []
  readonly permissions = new Map<string, unknown[]>()
  readonly forms = new Map<string, unknown[]>()
  readonly createCalls: Array<Record<string, unknown>> = []
  agents: Array<Record<string, unknown>> | null = null
  private counter = 0
  private messageCounter = 0
  autoComplete = false

  seedSession(parentID?: string): FakeSession {
    const id = parentID
      ? `ses_child_${++this.counter}`
      : `ses_${String(++this.counter).padStart(4, "0")}`
    const session: FakeSession = {
      id,
      ...(parentID ? { parentID } : {}),
      messages: [],
      outcome: null,
      idleAt: null,
      updatedAt: 0,
    }
    this.sessions.set(id, session)
    return session
  }

  completeTurn(sessionID: string, text: string, outcome = "succeeded", at = Date.now()): void {
    const session = this.sessions.get(sessionID)
    if (!session) throw new Error(`session ${sessionID} not found`)
    const id = `msg_${++this.messageCounter}`
    session.messages.push({
      type: "assistant",
      id,
      content: [{ type: "text", text }],
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      time: { created: at, completed: at },
      cost: 0.001,
      tokens: { input: 1, output: 1 },
      finish: "stop",
    })
    session.messages.push({
      type: "idle",
      outcome,
      time: { created: at, completed: at },
    })
    session.outcome = outcome
    session.idleAt = at
    session.updatedAt = at
  }

  appendUser(sessionID: string, text: string, at = Date.now()): void {
    const session = this.sessions.get(sessionID)
    if (!session) throw new Error(`session ${sessionID} not found`)
    session.messages.push({ type: "user", id: `usr_${++this.messageCounter}`, text, time: { created: at } })
    session.updatedAt = at
    session.outcome = null
    session.idleAt = null
  }

  ctx(event?: EventStream): Ctx {
    return {
      location: { directory: "/repo" },
      event,
      ...(this.agents ? {
        agent: {
          list: async () => this.agents,
        },
      } : {}),
      session: {
        create: async (input: Record<string, unknown>) => {
          this.createCalls.push(input)
          const session = this.seedSession()
          return { id: session.id }
        },
        get: async ({ sessionID }: { sessionID: string }) => {
          const session = this.sessions.get(sessionID)
          if (!session) throw new Error(`session ${sessionID} not found`)
          return {
            id: session.id,
            ...(session.parentID ? { parentID: session.parentID } : {}),
            title: null,
            agent: null,
            model: null,
            outcome: session.outcome,
            time: { updated: session.updatedAt, idle: session.idleAt },
            tokens: null,
            cost: null,
            location: { directory: "/repo" },
          }
        },
        context: async ({ sessionID }: { sessionID: string }) => {
          const session = this.sessions.get(sessionID)
          if (!session) throw new Error(`session ${sessionID} not found`)
          return session.messages
        },
        prompt: async ({ sessionID, text }: { sessionID: string; text: string }) => {
          if (!this.sessions.has(sessionID)) throw new Error(`session ${sessionID} not found`)
          this.prompts.push({ sessionID, text })
          this.appendUser(sessionID, text, Date.now())
          if (this.autoComplete) this.completeTurn(sessionID, "ordinary done")
          return { id: `ack_${this.prompts.length}` }
        },
        interrupt: async () => ({}),
        wait: async () => ({}),
        list: async ({ parentID }: { parentID?: string | null }) => {
          const data = [...this.sessions.values()]
            .filter((session) => parentID == null || session.parentID === parentID)
            .map((session) => ({
              id: session.id,
              parentID: session.parentID ?? null,
              outcome: session.outcome,
              time: { updated: session.updatedAt, idle: session.idleAt },
            }))
          return { data }
        },
      },
      permission: {
        list: async ({ sessionID }: { sessionID: string }) => this.permissions.get(sessionID) ?? [],
      },
      form: {
        list: async ({ sessionID }: { sessionID: string }) => this.forms.get(sessionID) ?? [],
      },
      storage: this.storage,
    }
  }
}

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean }

function textOf(result: unknown): string {
  return ((result as ToolResult).content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n")
}

function payload(result: unknown): any {
  return JSON.parse(textOf(result))
}

async function callTool(server: McpServerHandle, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const client = new Client({ name: "gangway-wave-test", version: "0.0.1" })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`)))
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult
  } finally {
    await client.close()
  }
}

async function recordOf(backend: WaveBackend, requestID: string): Promise<OperationRecord> {
  const page = await backend.storage.scan({ prefix: "operations/", limit: 100 })
  const found = page.entries.find((entry) => (entry.value as any)?.requestID === requestID)
  if (!found) throw new Error(`operation ${requestID} not found`)
  return found.value as OperationRecord
}

function event(
  type: string,
  sessionID: string,
  data: Record<string, unknown>,
  created: number,
  id: string,
): Record<string, unknown> {
  return { id, type, created, data: { sessionID, ...data } }
}

function createdChild(sessionID: string, parentID: string, created: number, id: string) {
  return event("session.created", sessionID, { parentID, title: "child" }, created, id)
}

const VERDICT_OK = 'GANGWAY_WAVE_VERDICT: {"status":"succeeded","summary":"bounded wave complete"}'

async function startWave(
  server: McpServerHandle,
  requestID: string,
  extra: Record<string, unknown> = {},
): Promise<any> {
  return payload(await callTool(server, "opencode_start_session", {
    prompt: "coordinate one bounded wave",
    requestID,
    wait: false,
    orchestration: true,
    ...extra,
  }))
}

class FakeStream {
  private queue: unknown[] = []
  private waiters: Array<{ resolve(value: IteratorResult<unknown>): void; reject(error: unknown): void }> = []
  private failure: unknown = null
  private ended = false

  async *[Symbol.asyncIterator]() {
    while (true) {
      const result = await this.next()
      if (result.done) return
      yield result.value
    }
  }
  next(): Promise<IteratorResult<unknown>> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.queue.length > 0) return Promise.resolve({ value: this.queue.shift(), done: false })
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }
  push(value: unknown): void {
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve({ value, done: false })
    else this.queue.push(value)
  }
  fail(error: unknown): void {
    this.failure = error
    for (const waiter of this.waiters.splice(0)) waiter.reject(error)
  }
  finish(): void {
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }
  return(): Promise<IteratorResult<unknown>> {
    this.ended = true
    return Promise.resolve({ value: undefined, done: true })
  }
}

function fakeSource(): { source: EventStream; streams: FakeStream[] } {
  const streams: FakeStream[] = []
  return {
    streams,
    source: {
      subscribe() {
        const stream = new FakeStream()
        streams.push(stream)
        return stream
      },
    },
  }
}

describe("opt-in wave tracking", () => {
  test("observed timeline stays active across intermediate success and completes only on final verdict with descendants settled", async () => {
    const backend = new WaveBackend()
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      const started = await startWave(server, "wave-observed", { notify: true })
      expect(started.state).toBe("submitted")
      expect(started.wave).toMatchObject({ enabled: true, phase: "running", verdictState: "missing" })
      const parent = started.sessionID as string
      const op = await recordOf(backend, "wave-observed")
      const base = op.submittedAt! + 100
      const child = backend.seedSession(parent)

      // 16:42:03: child exists and parent finishes an intermediate turn while
      // the native child is still running.
      await recordExecutionEvent(backend.ctx(), createdChild(child.id, parent, base, "evt_child_created"))
      await recordExecutionEvent(backend.ctx(), event("session.execution.started", child.id, {}, base + 1, "evt_child_start"))
      backend.completeTurn(parent, "working on the wave", "succeeded", base + 2)
      const intermediateSuccess = await recordExecutionEvent(
        backend.ctx(),
        event("session.execution.succeeded", parent, {}, base + 2, "evt_parent_intermediate_success"),
      )
      expect(intermediateSuccess).toMatchObject({ handled: true, terminal: false })
      const intermediate = await recordExecutionEvent(
        backend.ctx(),
        event("session.idle", parent, {}, base + 3, "evt_parent_intermediate_idle"),
      )
      expect(intermediate).toMatchObject({ handled: true, terminal: false })
      let current = await recordOf(backend, "wave-observed")
      expect(current.state).toBe("submitted")
      expect(current.wave?.parentOutcomes[0]?.outcome).toBe("succeeded")
      expect(current.wave?.descendants[child.id]).toMatchObject({ settled: false, state: "running" })

      // An explicit success verdict emitted before descendants settle is not
      // final yet; evidence is preserved without premature success.
      backend.completeTurn(parent, VERDICT_OK, "succeeded", base + 4)
      const premature = await recordExecutionEvent(
        backend.ctx(),
        event("session.execution.succeeded", parent, {}, base + 5, "evt_parent_premature_success"),
      )
      expect(premature).toMatchObject({ handled: true, terminal: false })
      current = await recordOf(backend, "wave-observed")
      expect(current.state).toBe("submitted")
      expect(current.wave?.verdictState).toBe("valid")
      expect(current.wave?.descendants[child.id]?.settled).toBe(false)

      // 16:45:15: native child works and settles after the intermediate parent
      // event; the parent has not yet produced a final turn after the child.
      backend.completeTurn(child.id, "child work done", "succeeded", base + 6)
      const childSettled = await recordExecutionEvent(
        backend.ctx(),
        event("session.execution.succeeded", child.id, {}, base + 7, "evt_child_succeeded"),
      )
      expect(childSettled).toMatchObject({ handled: true, terminal: false })
      current = await recordOf(backend, "wave-observed")
      expect(current.state).toBe("submitted")
      expect(current.wave?.descendants[child.id]).toMatchObject({ settled: true, outcome: "succeeded" })

      // Duplicate child terminal event is ignored; it cannot complete anything.
      const duplicateChild = await recordExecutionEvent(
        backend.ctx(),
        event("session.execution.succeeded", child.id, {}, base + 7, "evt_child_succeeded"),
      )
      expect(duplicateChild).toMatchObject({ handled: false, reason: "duplicate-event" })

      // 16:52:44: parent resumes, reports the explicit final verdict, and idles.
      backend.completeTurn(parent, VERDICT_OK, "succeeded", base + 8)
      const final = await recordExecutionEvent(
        backend.ctx(),
        event("session.idle", parent, {}, base + 9, "evt_parent_final_idle"),
      )
      expect(final).toMatchObject({ handled: true, terminal: true, state: "completed" })
      current = await recordOf(backend, "wave-observed")
      expect(current.state).toBe("completed")
      expect(current.completion?.outcome).toBe("succeeded")
      expect(current.completion?.text).toContain("GANGWAY_WAVE_VERDICT")
      expect(current.wave?.verdict).toMatchObject({ status: "succeeded", summary: "bounded wave complete" })
      expect(current.wave?.descendants[child.id]?.settled).toBe(true)

      const status = payload(await callTool(server, "opencode_status", {
        sessionID: parent,
        requestID: "wave-observed",
      }))
      expect(status.status).toBe("completed")
      expect(status.wave.verdictState).toBe("valid")
      expect(status.wave.pendingDescendants).toEqual([])
    } finally {
      server.stop()
    }
  })

  test("pending children and child attention keep the wave active and surface needsInput", async () => {
    const backend = new WaveBackend()
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      const started = await startWave(server, "wave-child-attention", { notify: true })
      const parent = started.sessionID as string
      const op = await recordOf(backend, "wave-child-attention")
      const base = op.submittedAt! + 100
      const child = backend.seedSession(parent)
      await recordExecutionEvent(backend.ctx(), createdChild(child.id, parent, base, "evt_child_created_a"))

      const asked = await recordExecutionEvent(
        backend.ctx(),
        event("permission.asked", child.id, {
          id: "per_child_1",
          action: "shell",
          resources: ["bun test"],
          message: "allow child command?",
        }, base + 1, "evt_child_permission"),
      )
      expect(asked).toMatchObject({ handled: true, attentionKey: "attention:permission:event:evt_child_permission" })
      const status = payload(await callTool(server, "opencode_status", {
        sessionID: parent,
        requestID: "wave-child-attention",
      }))
      expect(status.needsInput.kind).toBe("permission")
      expect(status.needsInput.requests[0].id).toBe("per_child_1")
      expect(status.wave.descendants[0].attention.requests[0].id).toBe("per_child_1")

      const waited = payload(await callTool(server, "opencode_wait", {
        sessionID: parent,
        requestID: "wave-child-attention",
        timeoutMs: 5_000,
      }))
      expect(waited.waitResult).toBe("needs-input")
      expect(waited.needsInput.requests[0].id).toBe("per_child_1")
      expect(waited.state).toBe("submitted")

      await recordExecutionEvent(
        backend.ctx(),
        event("permission.replied", child.id, { requestID: "per_child_1", reply: "once" }, base + 2, "evt_child_replied"),
      )
      backend.completeTurn(child.id, "child finished", "succeeded", base + 3)
      backend.completeTurn(parent, VERDICT_OK, "succeeded", base + 4)
      const done = await recordExecutionEvent(
        backend.ctx(),
        event("session.idle", parent, {}, base + 5, "evt_parent_final_idle_a"),
      )
      expect(done).toMatchObject({ handled: true, terminal: true })
      expect((await recordOf(backend, "wave-child-attention")).attention ?? null).toBeNull()
    } finally {
      server.stop()
    }
  })

  test("failure, blocked, input-required, invalid and missing verdicts never report false success", async () => {
    const backend = new WaveBackend()
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      // failed verdict
      let started = await startWave(server, "wave-failed")
      let parent = started.sessionID as string
      let op = await recordOf(backend, "wave-failed")
      let base = op.submittedAt! + 100
      backend.completeTurn(parent, 'GANGWAY_WAVE_VERDICT: {"status":"failed","error":"checks failed"}', "failed", base)
      await recordExecutionEvent(backend.ctx(), event("session.idle", parent, {}, base + 1, "evt_failed_idle"))
      let current = await recordOf(backend, "wave-failed")
      expect(current.state).toBe("failed")
      expect(current.completion?.outcome).toBe("failed")
      expect(current.error).toContain("checks failed")

      // blocked verdict
      started = await startWave(server, "wave-blocked")
      parent = started.sessionID as string
      op = await recordOf(backend, "wave-blocked")
      base = op.submittedAt! + 100
      backend.completeTurn(parent, 'GANGWAY_WAVE_VERDICT: {"status":"blocked","summary":"missing capability"}', "succeeded", base)
      await recordExecutionEvent(backend.ctx(), event("session.idle", parent, {}, base + 1, "evt_blocked_idle"))
      current = await recordOf(backend, "wave-blocked")
      expect(current.state).toBe("failed")
      expect(current.completion?.outcome).toBe("blocked")
      expect(current.wave?.phase).toBe("blocked")

      // input-required verdict remains active, surfaces needsInput, no success
      started = await startWave(server, "wave-input")
      parent = started.sessionID as string
      op = await recordOf(backend, "wave-input")
      base = op.submittedAt! + 100
      backend.completeTurn(parent, 'GANGWAY_WAVE_VERDICT: {"status":"input-required","summary":"choose a branch"}', "succeeded", base)
      await recordExecutionEvent(backend.ctx(), event("session.idle", parent, {}, base + 1, "evt_input_idle"))
      current = await recordOf(backend, "wave-input")
      expect(current.state).toBe("submitted")
      expect(current.wave?.phase).toBe("input-required")
      expect(current.attention?.forms[0]?.id).toBe("wave-input-required")
      const inputStatus = payload(await callTool(server, "opencode_status", { sessionID: parent, requestID: "wave-input" }))
      expect(inputStatus.status).not.toBe("completed")
      expect(inputStatus.needsInput.forms[0].title).toContain("choose a branch")

      // invalid verdict fails clearly instead of completing
      started = await startWave(server, "wave-invalid")
      parent = started.sessionID as string
      op = await recordOf(backend, "wave-invalid")
      base = op.submittedAt! + 100
      backend.completeTurn(parent, "GANGWAY_WAVE_VERDICT: {not json", "succeeded", base)
      await recordExecutionEvent(backend.ctx(), event("session.idle", parent, {}, base + 1, "evt_invalid_idle"))
      current = await recordOf(backend, "wave-invalid")
      expect(current.state).toBe("failed")
      expect(current.error).toContain("invalid wave verdict")
      expect(current.wave?.verdictState).toBe("invalid")

      // missing verdict stays active and surfaces the missing verdict
      started = await startWave(server, "wave-missing")
      parent = started.sessionID as string
      op = await recordOf(backend, "wave-missing")
      base = op.submittedAt! + 100
      backend.completeTurn(parent, "looks done but has no marker", "succeeded", base)
      await recordExecutionEvent(backend.ctx(), event("session.idle", parent, {}, base + 1, "evt_missing_idle"))
      current = await recordOf(backend, "wave-missing")
      expect(current.state).toBe("submitted")
      expect(current.completion).toBeNull()
      expect(current.wave?.verdictState).toBe("missing")
      expect(current.wave?.verdictError).toBe("missing explicit final verdict")
      const waited = payload(await callTool(server, "opencode_wait", {
        sessionID: parent,
        requestID: "wave-missing",
        timeoutMs: 250,
      }))
      expect(waited.timedOut).toBe(true)
      expect(waited.wave.verdictState).toBe("missing")
      expect(waited.state).not.toBe("completed")
    } finally {
      server.stop()
    }
  })

  test("child events before session.created and missing explicit required descendants are recovered without false success", async () => {
    const backend = new WaveBackend()
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      const requireId = "ses_required_missing"
      const started = await startWave(server, "wave-required", { requiredDescendants: [requireId] })
      const parent = started.sessionID as string
      const op = await recordOf(backend, "wave-required")
      const base = op.submittedAt! + 100
      const child = backend.seedSession(parent)

      // Child terminal event arrives before session.created. Session lookup
      // resolves its parent so the evidence is not dropped.
      backend.completeTurn(child.id, "early terminal", "succeeded", base + 2)
      const early = await recordExecutionEvent(
        backend.ctx(),
        event("session.execution.succeeded", child.id, {}, base + 1, "evt_early_child_terminal"),
      )
      expect(early).toMatchObject({ handled: true, terminal: false })
      const lateCreated = await recordExecutionEvent(
        backend.ctx(),
        createdChild(child.id, parent, base - 1, "evt_late_child_created"),
      )
      expect(lateCreated.handled).toBe(false)
      let current = await recordOf(backend, "wave-required")
      expect(current.wave?.descendants[child.id]).toMatchObject({ settled: true, outcome: "succeeded" })

      backend.completeTurn(parent, VERDICT_OK, "succeeded", base + 3)
      await recordExecutionEvent(backend.ctx(), event("session.idle", parent, {}, base + 4, "evt_required_idle"))
      current = await recordOf(backend, "wave-required")
      expect(current.state).toBe("submitted")
      expect(current.wave?.descendants[requireId]).toMatchObject({ settled: false, state: "missing" })
      const requiredStatus = payload(await callTool(server, "opencode_status", {
        sessionID: parent,
        requestID: "wave-required",
      }))
      expect(requiredStatus.wave.pendingDescendants).toContain(requireId)
    } finally {
      server.stop()
    }
  })

  test("exactly-once terminal notification under duplicate replay and reconnect recovery", async () => {
    const backend = new WaveBackend()
    const { source, streams } = fakeSource()
    const worker = crypto.randomUUID()
    const payloads: DeliveryPayload[] = []
    const accepted = Promise.withResolvers<void>()
    const transport: DeliveryTransport = {
      async send({ payload }) {
        payloads.push(payload)
        accepted.resolve()
        return { recipientThreadId: worker, turnId: "turn_wave" }
      },
    }
    const monitor = startExecutionMonitor(backend.ctx(source), {
      reconnectDelayMs: 5,
      reconcileIntervalMs: 10_000,
      onEvent(_event, result) {
        if (result.handled && result.requestID && result.terminal) {
          void deliverRecordedOperation(backend.ctx(), result.requestID, { transport })
        }
      },
      onDeliveryReconciled(candidates) {
        for (const candidate of candidates) {
          if (candidate.result) void deliverRecordedOperation(backend.ctx(), candidate.requestID, { transport })
        }
      },
    })
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      await monitor.ready
      const started = await startWave(server, "wave-replay", { notify: true })
      const parent = started.sessionID as string
      const op = await recordOf(backend, "wave-replay")
      await saveOperation(backend.ctx(), { ...op, codexThreadId: worker })
      const base = op.submittedAt! + 100
      const child = backend.seedSession(parent)

      streams[0].push(createdChild(child.id, parent, base, "evt_replay_child_created"))
      streams[0].push(event("session.idle", child.id, {}, base + 1, "evt_replay_child_idle"))
      backend.completeTurn(child.id, "done", "succeeded", base + 1)
      backend.completeTurn(parent, VERDICT_OK, "succeeded", base + 2)
      const finalEvent = event("session.idle", parent, {}, base + 3, "evt_replay_final_idle")
      streams[0].push(finalEvent)
      await accepted.promise
      expect(payloads).toHaveLength(1)
      expect(payloads[0]).toMatchObject({
        kind: "gangway.operation.result",
        requestID: "wave-replay",
        outcome: "succeeded",
      })

      // Replay the exact terminal idle and re-run delivery/reconciliation: no
      // second accepted notification is sent.
      streams[0].push(finalEvent)
      await new Promise((resolve) => setTimeout(resolve, 30))
      const duplicate = await recordExecutionEvent(backend.ctx(), finalEvent)
      expect(duplicate.handled).toBe(false)
      const second = await deliverRecordedOperation(backend.ctx(), "wave-replay", { transport })
      expect(second).toMatchObject({ status: "skipped", reason: "already-accepted" })
      expect(payloads).toHaveLength(1)
      monitor.stop()
      server.stop()

      // Restart/reconnect: drop the stream, finish a child + final parent turn
      // while disconnected, then reconcile from the durable record.
      const restart = new WaveBackend()
      restart.storage.map.set("operations/seed", {})
      const restartServer = startMcpServer({ port: 0, ctx: restart.ctx() })
      const restartStarted = await startWave(restartServer, "wave-recover", { notify: true })
      const restartParent = restartStarted.sessionID as string
      let recoveryOp = await recordOf(restart, "wave-recover")
      await saveOperation(restart.ctx(), { ...recoveryOp, codexThreadId: worker })
      const recoveryBase = recoveryOp.submittedAt! + 100
      const recoveryChild = restart.seedSession(restartParent)
      await recordExecutionEvent(restart.ctx(), createdChild(recoveryChild.id, restartParent, recoveryBase, "evt_recover_created"))
      restart.completeTurn(recoveryChild.id, "background child done", "succeeded", recoveryBase + 1)
      restart.completeTurn(restartParent, VERDICT_OK, "succeeded", recoveryBase + 2)
      const recoveredPayloads: DeliveryPayload[] = []
      const recoveredTransport: DeliveryTransport = {
        async send({ payload }) {
          recoveredPayloads.push(payload)
          return { recipientThreadId: worker, turnId: "turn_recover" }
        },
      }
      const restartSource = fakeSource()
      const reconciled = Promise.withResolvers<void>()
      const recoveryMonitor = startExecutionMonitor(restart.ctx(restartSource.source), {
        reconnectDelayMs: 5,
        reconcileIntervalMs: 10_000,
        onDeliveryReconciled(candidates) {
          for (const candidate of candidates) {
            if (!candidate.result) continue
            void deliverRecordedOperation(restart.ctx(), candidate.requestID, { transport: recoveredTransport })
              .then(() => reconciled.resolve())
          }
        },
      })
      try {
        await recoveryMonitor.ready
        await reconciled.promise
        expect(recoveredPayloads).toHaveLength(1)
        expect(recoveredPayloads[0]).toMatchObject({ requestID: "wave-recover", outcome: "succeeded" })
        // A second reconciliation/reload does not notify again.
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(recoveredPayloads).toHaveLength(1)
        recoveryOp = await recordOf(restart, "wave-recover")
        expect(recoveryOp.state).toBe("completed")
      } finally {
        recoveryMonitor.stop()
        restartServer.stop()
      }
    } finally {
      monitor.stop()
      server.stop()
    }
  })

  test("ordinary request behavior is unchanged when orchestration is not opted in", async () => {
    const backend = new WaveBackend()
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      const started = payload(await callTool(server, "opencode_start_session", {
        prompt: "ordinary task",
        requestID: "ordinary-request",
        wait: false,
      }))
      expect(started.wave).toBeUndefined()
      expect(started.orchestration).toBeUndefined()
      const op = await recordOf(backend, "ordinary-request")
      const base = op.submittedAt! + 100
      backend.completeTurn(started.sessionID, "ordinary answer", "succeeded", base)
      const done = await recordExecutionEvent(
        backend.ctx(),
        event("session.idle", started.sessionID, {}, base + 1, "evt_ordinary_idle"),
      )
      expect(done).toMatchObject({ handled: true, terminal: true, state: "completed" })
      const recorded = await recordOf(backend, "ordinary-request")
      expect(recorded.wave).toBeNull()
      expect(recorded.completion?.text).toBe("ordinary answer")
    } finally {
      server.stop()
    }
  })
})

describe("wave launch contract and routing", () => {
  const slugineer = { id: "slugineer", mode: "primary", permissions: [] }
  const comfyrvProducer = {
    id: "comfyrv-producer",
    mode: "primary",
    permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
  }
  const cgProducer = {
    id: "cg-producer",
    mode: "primary",
    permissions: [
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "subagent", resource: "cg-world", effect: "allow" },
      { action: "subagent", resource: "cg-story", effect: "allow" },
      { action: "subagent", resource: "cg-art", effect: "allow" },
      { action: "subagent", resource: "cg-gameplay", effect: "allow" },
      { action: "subagent", resource: "cg-tooling", effect: "allow" },
      { action: "subagent", resource: "cg-reviewer", effect: "allow" },
    ],
  }

  test("parses canonical, fenced, missing and invalid verdicts", () => {
    expect(parseWaveVerdict('...\nGANGWAY_WAVE_VERDICT: {"status":"succeeded","summary":"ok"}')).toMatchObject({
      state: "valid",
      verdict: { status: "succeeded", summary: "ok" },
    })
    expect(parseWaveVerdict('```gangway-wave-verdict\n{"status":"input_required","summary":"pick one"}\n```')).toMatchObject({
      state: "valid",
      verdict: { status: "input-required" },
    })
    expect(parseWaveVerdict("no marker here")).toMatchObject({ state: "missing", verdict: null })
    expect(parseWaveVerdict("GANGWAY_WAVE_VERDICT: {bad json")).toMatchObject({ state: "invalid" })
    expect(parseWaveVerdict('GANGWAY_WAVE_VERDICT: {"status":"made-up"}')).toMatchObject({ state: "invalid" })
  })

  test("selects delegating, allowlisted and delegation-denied routes without changing policy", () => {
    expect(evaluateDelegation(slugineer)).toMatchObject({ kind: "wildcard", canDelegate: true })
    expect(evaluateDelegation(comfyrvProducer)).toMatchObject({ kind: "denied", canDelegate: false })
    expect(evaluateDelegation(cgProducer)).toMatchObject({
      kind: "allowlist",
      canDelegate: true,
      allowedSpecialists: ["cg-art", "cg-gameplay", "cg-reviewer", "cg-story", "cg-tooling", "cg-world"],
    })

    const delegating = selectWaveRoute({ agents: [slugineer], requestedAgent: "slugineer" })
    expect(delegating).toMatchObject({
      status: "ready",
      agentId: "slugineer",
      selection: "requested",
      capability: "wildcard",
    })

    const denied = selectWaveRoute({ agents: [comfyrvProducer], requestedAgent: "comfyrv-producer" })
    expect(denied).toMatchObject({ status: "blocked", agentId: null, capability: "denied" })
    expect(denied.error).toContain("cannot delegate subagents")

    const allowlisted = selectWaveRoute({
      agents: [cgProducer],
      requestedAgent: "cg-producer",
      requiredSpecialists: ["cg-world", "cg-reviewer"],
    })
    expect(allowlisted).toMatchObject({
      status: "ready",
      agentId: "cg-producer",
      capability: "allowlist",
      missingSpecialists: [],
    })
    expect(allowlisted.allowedSpecialists).toContain("cg-world")

    const missingSpecialist = selectWaveRoute({
      agents: [cgProducer],
      requestedAgent: "cg-producer",
      requiredSpecialists: ["cg-world", "cg-missing"],
    })
    expect(missingSpecialist).toMatchObject({
      status: "blocked",
      missingSpecialists: ["cg-missing"],
    })
    expect(missingSpecialist.error).toContain("cg-missing")

    // Auto selection prefers a compatible installed route and never bypasses an
    // explicit denial; with only the denied producer it remains blocked.
    const autoCompatible = selectWaveRoute({
      agents: [comfyrvProducer, slugineer],
      requiredSpecialists: ["general"],
    })
    expect(autoCompatible).toMatchObject({ status: "ready", agentId: "slugineer", selection: "compatible" })
    const autoDenied = selectWaveRoute({ agents: [comfyrvProducer] })
    expect(autoDenied).toMatchObject({ status: "blocked", agentId: null })
  })

  test("builds a quiet stable wave launch with optional notification and explicit verdict contract", () => {
    const launch = buildWaveLaunch({
      requestID: "wave-2026-12-17-demo",
      prompt: "Run one bounded Beads wave. Finish with the verdict marker.",
      directory: "/repo",
      agent: "gangway-wave-orchestrator",
      notify: true,
      specialists: ["cg-world", "cg-reviewer"],
      requiredDescendants: ["ses_child_1"],
    })
    expect(launch).toMatchObject({
      requestID: "wave-2026-12-17-demo",
      wait: false,
      orchestration: true,
      notify: true,
      agent: "gangway-wave-orchestrator",
      specialists: ["cg-world", "cg-reviewer"],
      requiredDescendants: ["ses_child_1"],
    })
    expect(() => buildWaveLaunch({ requestID: "", prompt: "x" })).toThrow("requestID")
    expect(() => buildWaveLaunch({ requestID: "stable", prompt: "" })).toThrow("prompt")
  })

  test("the Gangway-owned role and example launch document the reusable contract", () => {
    const role = readFileSync(".opencode/agents/gangway-wave-orchestrator.md", "utf8")
    expect(role).toContain("mode: primary")
    expect(role).toContain("model: opencode-go/deepseek-v4.1-flash")
    expect(role).toContain("GANGWAY_WAVE_VERDICT")
    expect(role).toContain("native OpenCode subagents")
    expect(role).toContain("Do not start a Codex loop")
    expect(role).toContain("Serialize shared resources")
    expect(role).toContain("acceptance criteria are verified")
    expect(role).toContain("delegation-denied")

    const docs = readFileSync("docs/wave-launch.md", "utf8")
    expect(docs).toContain("\"requestID\"")
    expect(docs).toContain("\"wait\": false")
    expect(docs).toContain("\"notify\": true")
    expect(docs).toContain("GANGWAY_WAVE_VERDICT")
    expect(docs).toContain("slugineer")
    expect(docs).toContain("cg-producer")
    expect(docs).toContain("comfyrv-producer")
    expect(docs).toContain("does not edit any external project")
  })

  test("tool launch validates route policy and surfaces blockers before creating a session", async () => {
    const backend = new WaveBackend()
    backend.agents = [slugineer, comfyrvProducer, cgProducer]
    const server = startMcpServer({ port: 0, ctx: backend.ctx() })
    try {
      const slug = await startWave(server, "launch-slugineer", { agent: "slugineer" })
      expect(slug.state).toBe("submitted")
      expect(slug.wave.launch).toMatchObject({
        agentId: "slugineer",
        capability: "wildcard",
        selection: "requested",
      })
      expect(backend.createCalls.at(-1)?.agent).toBe("slugineer")

      const denied = await startWave(server, "launch-comfyrv", { agent: "comfyrv-producer" })
      expect(denied).toMatchObject({
        requestID: "launch-comfyrv",
        sessionID: null,
        state: "blocked",
        status: "blocked",
      })
      expect(denied.error).toContain("cannot delegate subagents")
      expect(denied.wave.route).toMatchObject({ status: "blocked", agentId: null })
      const createsBefore = backend.createCalls.length
      expect((await recordOf(backend, "launch-slugineer")).requestID).toBe("launch-slugineer")

      const allowed = await startWave(server, "launch-cg", {
        agent: "cg-producer",
        specialists: ["cg-world", "cg-reviewer"],
      })
      expect(allowed.state).toBe("submitted")
      expect(allowed.wave.launch).toMatchObject({
        agentId: "cg-producer",
        capability: "allowlist",
        allowedSpecialists: ["cg-art", "cg-gameplay", "cg-reviewer", "cg-story", "cg-tooling", "cg-world"],
      })
      expect(backend.createCalls.length).toBe(createsBefore + 1)

      const missing = await startWave(server, "launch-cg-missing", {
        agent: "cg-producer",
        specialists: ["cg-world", "cg-missing"],
      })
      expect(missing).toMatchObject({ state: "blocked", sessionID: null })
      expect(missing.wave.route.missingSpecialists).toEqual(["cg-missing"])
      expect(backend.createCalls.length).toBe(createsBefore + 1)
    } finally {
      server.stop()
    }
  })
})
