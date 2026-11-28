import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import {
  createAntigravityAdapter,
  mapRecords,
  normalizeToolCalls,
  scanJsonObjects,
  scanJsonObjectsWithStats,
  type AntigravityRecord,
} from "../antigravity-adapter.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(here, "fixtures", "antigravity")
const ROOT = path.join(FIXTURE, "antigravity")
const SESSION_ONE = "11111111-1111-4111-8111-111111111111"
const SESSION_TWO = "22222222-2222-4222-8222-222222222222"
const SESSION_THREE = "33333333-3333-4333-8333-333333333333"
const SESSION_FOUR = "44444444-4444-4444-8444-444444444444"
const SESSION_FIVE = "55555555-5555-4555-8555-555555555555"

const SESSION_ONE_MESSAGES = [
  { type: "user", text: "Please help me test the Antigravity export pipeline." },
  {
    type: "assistant",
    content: [
      { type: "text", text: "I will inspect the project." },
      {
        type: "tool",
        name: "view_file",
        state: { input: { path: "/home/andy/Projects/Example/src/index.ts" } },
      },
    ],
  },
  {
    type: "assistant",
    content: [{ type: "text", text: "This response has a real newline\nand a second line." }],
  },
  {
    type: "assistant",
    content: [{ type: "tool", name: "run_command", state: { input: { command: "ls" } } }],
  },
  { type: "user", text: "A second user message." },
  { type: "assistant", content: [{ type: "text", text: "A second assistant message." }] },
  { type: "assistant", content: [{ type: "text", text: "A multi-line JSON object." }] },
]

async function readFixture(id: string): Promise<string> {
  return await fs.readFile(
    path.join(ROOT, "brain", id, ".system_generated", "logs", "transcript_full.jsonl"),
    "utf8",
  )
}

interface TempRoot {
  root: string
  cleanup: () => Promise<void>
}

async function makeRoot(
  sessions: Record<string, string>,
  history?: string,
): Promise<TempRoot> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "noit-antigravity-"))
  const root = path.join(base, "antigravity")
  const brain = path.join(root, "brain")
  for (const [id, text] of Object.entries(sessions)) {
    const logs = path.join(brain, id, ".system_generated", "logs")
    await fs.mkdir(logs, { recursive: true })
    await fs.writeFile(path.join(logs, "transcript_full.jsonl"), text, "utf8")
  }
  if (history !== undefined) {
    const cli = path.join(base, "antigravity-cli")
    await fs.mkdir(cli, { recursive: true })
    await fs.writeFile(path.join(cli, "history.jsonl"), history, "utf8")
  }
  return { root, cleanup: () => fs.rm(base, { recursive: true, force: true }) }
}

function userRecord(step: number, content: string, created_at?: string): AntigravityRecord {
  return {
    step_index: step,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    ...(created_at ? { created_at } : {}),
    content,
  }
}

function assistantRecord(step: number, content: string, created_at?: string): AntigravityRecord {
  return {
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    ...(created_at ? { created_at } : {}),
    content,
  }
}

describe("scanJsonObjects", () => {
  it("handles embedded newlines and multi-line records", async () => {
    const text = await readFixture(SESSION_ONE)
    const { objects, malformed, truncated } = scanJsonObjectsWithStats(text)
    expect(objects).toHaveLength(12)
    expect(malformed).toBe(0)
    expect(truncated).toBe(0)
    const embedded = objects.find(
      (record) =>
        (record as AntigravityRecord).content ===
        "This response has a real newline\nand a second line.",
    )
    expect(embedded).toBeDefined()
    const multiLine = objects.find(
      (record) => (record as AntigravityRecord).content === "A multi-line JSON object.",
    )
    expect(multiLine).toBeDefined()
  })

  it("recovers a valid record after a truncated one", () => {
    const text =
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":"cut' +
      '{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"ok"}'
    const { objects, malformed, truncated } = scanJsonObjectsWithStats(text)
    expect(objects).toEqual([
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "cut",
      },
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "ok",
      },
    ])
    expect(malformed).toBe(1)
    expect(truncated).toBe(1)
  })

  it("recovers multiple records after a truncated one", () => {
    const text =
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":"cut' +
      '{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"ok"}' +
      '{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","content":"done"}'
    const { objects } = scanJsonObjectsWithStats(text)
    expect(objects.map((record) => (record as AntigravityRecord).step_index)).toEqual([1, 2, 3])
  })

  it("handles escaped quotes and backslashes", () => {
    const text =
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":"a \\"quoted\\" \\\\ backslash"}'
    const { objects, malformed } = scanJsonObjectsWithStats(text)
    expect(malformed).toBe(0)
    expect(objects).toEqual([
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: 'a "quoted" \\ backslash',
      },
    ])
  })

  it("does not treat a brace inside a string as a record start", () => {
    const text =
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":"a { b"}\n' +
      '{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"ok"}'
    const { objects, malformed } = scanJsonObjectsWithStats(text)
    expect(malformed).toBe(0)
    expect(objects.map((record) => (record as AntigravityRecord).step_index)).toEqual([1, 2])
  })

  it("does not recover a nested object with only a type field", () => {
    expect(scanJsonObjects('{"type":"tool","args":{}}')).toEqual([])
    expect(scanJsonObjectsWithStats('{"type":"tool","args":{}}')).toEqual({
      objects: [],
      malformed: 0,
      truncated: 0,
    })
  })

  it("counts malformed and truncated record-shaped candidates only", () => {
    const text = '{P}\n{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE",'
    const { objects, malformed, truncated } = scanJsonObjectsWithStats(text)
    expect(objects).toEqual([
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE" },
    ])
    expect(malformed).toBe(1)
    expect(truncated).toBe(1)
  })

  it("skips leading garbage before the first record", () => {
    const text =
      'orphan text\n{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"ok"}'
    const { objects, malformed } = scanJsonObjectsWithStats(text)
    expect(malformed).toBe(0)
    expect(objects).toEqual([
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: "ok" },
    ])
  })

  it("returns an empty result for whitespace-only input", () => {
    expect(scanJsonObjects("   \n\t  ")).toEqual([])
    expect(scanJsonObjectsWithStats("   \n\t  ")).toEqual({
      objects: [],
      malformed: 0,
      truncated: 0,
    })
  })

  it("repairs a trailing comma before a closing brace", () => {
    const text = '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"x",}'
    const { objects, malformed } = scanJsonObjectsWithStats(text)
    expect(objects).toEqual([
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: "x" },
    ])
    expect(malformed).toBe(1)
  })

  it("does not emit a nested record from a balanced outer record", () => {
    const text =
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":"outer",' +
      '"nested":{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"inner"},}'
    const { objects } = scanJsonObjectsWithStats(text)
    expect(objects).toHaveLength(1)
    expect((objects[0] as AntigravityRecord).step_index).toBe(1)
    expect((objects[0] as AntigravityRecord).content).toBe("outer")
  })

  it("does not emit a JSON snippet from inside a string", () => {
    const text =
      '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":"here: ' +
      '{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"inner"}"}'
    const { objects } = scanJsonObjectsWithStats(text)
    expect(objects).toHaveLength(1)
    expect((objects[0] as AntigravityRecord).step_index).toBe(1)
    expect((objects[0] as AntigravityRecord).content).toBe("here: {")
  })
})

describe("normalizeToolCalls", () => {
  it("parses string args and keeps raw text on failure", () => {
    expect(normalizeToolCalls([{ name: "a", args: '{"x":1}' }])).toEqual([
      { name: "a", args: { x: 1 } },
    ])
    expect(normalizeToolCalls([{ name: "b", args: "not-json" }])).toEqual([
      { name: "b", args: "not-json" },
    ])
    expect(normalizeToolCalls(null)).toEqual([])
  })
})

describe("mapRecords", () => {
  it("maps roles, skips checkpoints and tool results, and sorts by created_at", async () => {
    const text = await readFixture(SESSION_ONE)
    const records = scanJsonObjects(text) as AntigravityRecord[]
    const { messages, debug } = mapRecords(records)
    expect(messages).toEqual(SESSION_ONE_MESSAGES)
    expect(debug).toMatchObject({
      records: 12,
      emitted: 7,
      skippedCheckpoint: 1,
      skippedToolResult: 1,
      skippedError: 1,
      skippedEmptyUser: 1,
      skippedEmptyAssistant: 1,
      skippedSystem: 0,
      skippedGeneric: 0,
      skippedSearchWeb: 0,
      skippedUnknown: 0,
      malformed: 0,
      truncated: 0,
    })
  })

  it("threads scanner malformed and truncated counts into debug", () => {
    const { debug } = mapRecords([], { malformed: 3, truncated: 2 })
    expect(debug.malformed).toBe(3)
    expect(debug.truncated).toBe(2)
  })

  it("breaks created_at ties by step_index", () => {
    const records: AntigravityRecord[] = [
      assistantRecord(2, "two", "2026-01-01T00:00:10Z"),
      assistantRecord(1, "one", "2026-01-01T00:00:10Z"),
    ]
    const { messages } = mapRecords(records)
    expect(messages).toEqual([
      { type: "assistant", content: [{ type: "text", text: "one" }] },
      { type: "assistant", content: [{ type: "text", text: "two" }] },
    ])
  })

  it("sorts records without created_at by step_index", () => {
    const records: AntigravityRecord[] = [assistantRecord(2, "two"), assistantRecord(1, "one")]
    const { messages } = mapRecords(records)
    expect(messages).toEqual([
      { type: "assistant", content: [{ type: "text", text: "one" }] },
      { type: "assistant", content: [{ type: "text", text: "two" }] },
    ])
  })

  it("keeps file order when both created_at and step_index are missing", () => {
    const records: AntigravityRecord[] = [
      { source: "MODEL", type: "PLANNER_RESPONSE", content: "first" },
      { source: "MODEL", type: "PLANNER_RESPONSE", content: "second" },
    ]
    const { messages } = mapRecords(records)
    expect(messages).toEqual([
      { type: "assistant", content: [{ type: "text", text: "first" }] },
      { type: "assistant", content: [{ type: "text", text: "second" }] },
    ])
  })

  it("gives GENERIC and SEARCH_WEB their own skip counters", () => {
    const { debug } = mapRecords([
      { source: "MODEL", type: "GENERIC", content: "generic" },
      { source: "MODEL", type: "SEARCH_WEB", content: "search" },
      { source: "MODEL", type: "SOMETHING_ELSE", content: "other" },
    ])
    expect(debug.skippedGeneric).toBe(1)
    expect(debug.skippedSearchWeb).toBe(1)
    expect(debug.skippedUnknown).toBe(1)
  })

  it("guards null and non-object entries", () => {
    const { messages, debug } = mapRecords([
      null as unknown as AntigravityRecord,
      "not-a-record" as unknown as AntigravityRecord,
      assistantRecord(1, "ok"),
    ])
    expect(messages).toEqual([{ type: "assistant", content: [{ type: "text", text: "ok" }] }])
    expect(debug.records).toBe(1)
  })

  it("skips empty and malformed input", () => {
    expect(mapRecords([])).toEqual({
      messages: [],
      debug: {
        records: 0,
        emitted: 0,
        skippedCheckpoint: 0,
        skippedToolResult: 0,
        skippedSystem: 0,
        skippedError: 0,
        skippedEmptyUser: 0,
        skippedEmptyAssistant: 0,
        skippedGeneric: 0,
        skippedSearchWeb: 0,
        skippedUnknown: 0,
        deduplicated: 0,
        malformed: 0,
        truncated: 0,
      },
    })
    const { messages } = mapRecords([
      { source: "MODEL", type: "PLANNER_RESPONSE" },
      { source: "USER_EXPLICIT", type: "USER_INPUT", content: "  " },
      { source: "SYSTEM", type: "CHECKPOINT", content: "dup" },
    ])
    expect(messages).toEqual([])
  })

  it("deduplicates identical records and counts them", () => {
    const { messages, debug } = mapRecords([
      userRecord(1, "hello"),
      userRecord(1, "hello"),
      userRecord(2, "world"),
      assistantRecord(3, "hello"),
    ])
    expect(messages).toEqual([
      { type: "user", text: "hello" },
      { type: "user", text: "world" },
      { type: "assistant", content: [{ type: "text", text: "hello" }] },
    ])
    expect(debug.records).toBe(4)
    expect(debug.emitted).toBe(3)
    expect(debug.deduplicated).toBe(1)
  })

  it("does not deduplicate records that differ", () => {
    const { messages, debug } = mapRecords([
      userRecord(1, "hello"),
      userRecord(1, "hello there"),
      userRecord(2, "hello"),
    ])
    expect(messages).toHaveLength(3)
    expect(debug.deduplicated).toBe(0)
  })
})

describe("createAntigravityAdapter", () => {
  it("detects the brain directory", () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    expect(adapter.detect()).toBe(true)
    expect(createAntigravityAdapter({ root: path.join(FIXTURE, "missing") }).detect()).toBe(false)
  })

  it("attributes sessions by history first and transcript paths next", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Example")
    const byId = new Map(sessions.map((session) => [session.id, session]))
    expect(byId.get(SESSION_ONE)?.projectID).toBe("antigravity:/home/andy/projects/example")
    expect(byId.get(SESSION_ONE)?.directory).toBe("/home/andy/Projects/Example")
    expect(byId.get(SESSION_ONE)?.source).toBe("antigravity")
    expect(byId.get(SESSION_TWO)?.projectID).toBe("antigravity:unattributed")
    expect(byId.get(SESSION_TWO)?.directory).toBe("")
    expect(byId.get(SESSION_THREE)?.projectID).toBe("antigravity:unattributed")
    expect(byId.get(SESSION_THREE)?.directory).toBe("")
  })

  it("uses history attribution for a different requested directory", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Other")
    const byId = new Map(sessions.map((session) => [session.id, session]))
    expect(byId.get(SESSION_TWO)?.projectID).toBe("antigravity:/home/andy/projects/other")
    expect(byId.get(SESSION_TWO)?.directory).toBe("/home/andy/Projects/Other")
    expect(byId.get(SESSION_ONE)?.projectID).toBe("antigravity:unattributed")
  })

  it("includes unattributed sessions only when asked", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT, includeUnattributed: true })
    const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Example")
    const byId = new Map(sessions.map((session) => [session.id, session]))
    expect(byId.get(SESSION_THREE)?.projectID).toBe("antigravity:/home/andy/projects/example")
    expect(byId.get(SESSION_THREE)?.directory).toBe("/home/andy/Projects/Example")
    expect(byId.get(SESSION_TWO)?.projectID).toBe("antigravity:unattributed")
  })

  it("does not attribute from a checkpoint with another workspace path", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Other")
    const byId = new Map(sessions.map((session) => [session.id, session]))
    expect(byId.get(SESSION_FOUR)?.projectID).toBe("antigravity:unattributed")
    expect(byId.get(SESSION_FOUR)?.directory).toBe("")
  })

  it("keeps a transcript-attributed-elsewhere session excluded from includeUnattributed", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT, includeUnattributed: true })
    const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Example")
    const byId = new Map(sessions.map((session) => [session.id, session]))
    expect(byId.get(SESSION_FIVE)?.projectID).toBe("antigravity:unattributed")
    expect(byId.get(SESSION_FIVE)?.directory).toBe("")
    expect(byId.get(SESSION_THREE)?.projectID).toBe("antigravity:/home/andy/projects/example")
  })

  it("findSession uses the history index", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    expect(await adapter.findSession(SESSION_TWO)).toMatchObject({
      id: SESSION_TWO,
      directory: "/home/andy/Projects/Other",
      projectID: "antigravity:/home/andy/projects/other",
    })
    expect(await adapter.findSession(SESSION_ONE)).toMatchObject({
      id: SESSION_ONE,
      directory: "",
      projectID: "antigravity:unattributed",
    })
    expect(await adapter.findSession("missing")).toBeUndefined()
  })

  it("reads sessions and asserts exact emitted messages", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    const payload = await adapter.readSession(SESSION_ONE)
    expect(payload.hasRows).toBe(true)
    expect(payload.messages).toEqual(SESSION_ONE_MESSAGES)
    expect(adapter.debug.records).toBe(12)
    expect(adapter.debug.emitted).toBe(7)
    expect(await adapter.readSession("missing")).toEqual({ messages: [], hasRows: false })
  })

  it("does not accumulate debug counters across repeated reads", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    await adapter.readSession(SESSION_ONE)
    await adapter.readSession(SESSION_ONE)
    expect(adapter.debug.records).toBe(12)
    expect(adapter.debug.emitted).toBe(7)
  })

  it("returns project ids for a directory", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    expect(await adapter.projectIdsForDirectory("/home/andy/Projects/Example")).toEqual([
      "antigravity:/home/andy/projects/example",
    ])
  })

  it("rejects path traversal in sessionId", async () => {
    const adapter = createAntigravityAdapter({ root: ROOT })
    expect(await adapter.findSession("../../etc/passwd")).toBeUndefined()
    expect(await adapter.readSession("../../etc/passwd")).toEqual({
      messages: [],
      hasRows: false,
    })
  })

  it("filters non-UUID and non-session directories", async () => {
    const temp = await makeRoot({
      "not-a-uuid": '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"x"}',
      "tempmediaStorage": '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"x"}',
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      expect(await adapter.listSessions(undefined, "/tmp/project")).toEqual([])
    } finally {
      await temp.cleanup()
    }
  })

  it("deduplicates duplicate ids across roots", async () => {
    const first = await makeRoot({
      [SESSION_ONE]: '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"first"}',
    })
    const second = await makeRoot({
      [SESSION_ONE]: '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"second"}',
    })
    try {
      const adapter = createAntigravityAdapter({ root: [first.root, second.root] })
      const sessions = await adapter.listSessions(undefined, "/tmp/project")
      expect(sessions.filter((session) => session.id === SESSION_ONE)).toHaveLength(1)
      expect(sessions[0]?.title).toBe("first")
    } finally {
      await first.cleanup()
      await second.cleanup()
    }
  })

  it("does not match a directory without a leading boundary", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]: JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "working in /prefix/foo/bar",
      }),
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      const sessions = await adapter.listSessions(undefined, "/foo/bar")
      expect(sessions[0]?.projectID).toBe("antigravity:unattributed")
    } finally {
      await temp.cleanup()
    }
  })

  it("does not match a directory without a trailing boundary", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]: JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "working in /foo/barbaz",
      }),
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      const sessions = await adapter.listSessions(undefined, "/foo/bar")
      expect(sessions[0]?.projectID).toBe("antigravity:unattributed")
    } finally {
      await temp.cleanup()
    }
  })

  it("titles the session from the earliest user message", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]: [
        JSON.stringify(userRecord(2, "later", "2026-01-02T00:00:00Z")),
        JSON.stringify(userRecord(1, "earlier", "2026-01-01T00:00:00Z")),
      ].join("\n"),
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      const session = await adapter.findSession(SESSION_ONE)
      expect(session?.title).toBe("earlier")
    } finally {
      await temp.cleanup()
    }
  })

  it("handles empty and malformed transcripts", async () => {
    const temp = await makeRoot({
      "44444444-4444-4444-8444-444444444444": "",
      "55555555-5555-4555-8555-555555555555":
        '{"source":"USER_EXPLICIT","type":"USER_INPUT","content":"ok"}\n{"broken": }\n',
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      expect(await adapter.readSession("44444444-4444-4444-8444-444444444444")).toEqual({
        messages: [],
        hasRows: false,
      })
      const payload = await adapter.readSession("55555555-5555-4555-8555-555555555555")
      expect(payload.hasRows).toBe(true)
      expect(payload.messages).toEqual([{ type: "user", text: "ok" }])
      expect(adapter.debug.malformed).toBe(0)
    } finally {
      await temp.cleanup()
    }
  })

  it("handles a whitespace-only transcript", async () => {
    const temp = await makeRoot({
      "44444444-4444-4444-8444-444444444444": "   \n\t  ",
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      expect(await adapter.readSession("44444444-4444-4444-8444-444444444444")).toEqual({
        messages: [],
        hasRows: false,
      })
      expect(adapter.debug.malformed).toBe(0)
      expect(adapter.debug.truncated).toBe(0)
    } finally {
      await temp.cleanup()
    }
  })

  it("handles a transcript with only malformed records", async () => {
    const temp = await makeRoot({
      "44444444-4444-4444-8444-444444444444":
        '{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","content":',
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      const payload = await adapter.readSession("44444444-4444-4444-8444-444444444444")
      expect(payload).toEqual({ messages: [], hasRows: false })
      expect(adapter.debug.malformed).toBe(1)
      expect(adapter.debug.truncated).toBe(1)
    } finally {
      await temp.cleanup()
    }
  })

  it("tolerates malformed history lines and falls back to transcript.jsonl", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "noit-antigravity-"))
    try {
      const root = path.join(base, "antigravity")
      const logs = path.join(
        root,
        "brain",
        SESSION_ONE,
        ".system_generated",
        "logs",
      )
      await fs.mkdir(logs, { recursive: true })
      await fs.writeFile(
        path.join(logs, "transcript.jsonl"),
        '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"fallback"}\n',
        "utf8",
      )
      const cli = path.join(base, "antigravity-cli")
      await fs.mkdir(cli, { recursive: true })
      await fs.writeFile(
        path.join(cli, "history.jsonl"),
        `not json\n${JSON.stringify({ conversationId: SESSION_ONE, workspace: "/tmp/project" })}\n`,
        "utf8",
      )
      const adapter = createAntigravityAdapter({ root })
      const sessions = await adapter.listSessions(undefined, "/tmp/project")
      expect(sessions).toHaveLength(1)
      expect(sessions[0]?.projectID).toBe("antigravity:/tmp/project")
      const payload = await adapter.readSession(SESSION_ONE)
      expect(payload.messages).toEqual([{ type: "user", text: "fallback" }])
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("rejects a symlinked brain directory that escapes the root", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "noit-antigravity-"))
    try {
      const root = path.join(base, "antigravity")
      const brain = path.join(root, "brain")
      await fs.mkdir(brain, { recursive: true })
      const secret = path.join(base, "secret")
      const logs = path.join(secret, ".system_generated", "logs")
      await fs.mkdir(logs, { recursive: true })
      const secretFile = path.join(logs, "transcript_full.jsonl")
      await fs.writeFile(
        secretFile,
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "secret",
        }),
        "utf8",
      )
      const symlinked = path.join(brain, SESSION_ONE)
      await fs.symlink(secret, symlinked)
      const symlinkTranscript = path.join(
        symlinked,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      )
      const readFile = vi.spyOn(fs, "readFile")
      try {
        const adapter = createAntigravityAdapter({ root })
        expect(await adapter.findSession(SESSION_ONE)).toBeUndefined()
        expect(await adapter.readSession(SESSION_ONE)).toEqual({ messages: [], hasRows: false })
        expect(await adapter.listSessions(undefined, "/tmp/project")).toEqual([])
        expect(readFile).not.toHaveBeenCalledWith(secretFile, "utf8")
        expect(readFile).not.toHaveBeenCalledWith(symlinkTranscript, "utf8")
      } finally {
        readFile.mockRestore()
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("excludes a checkpoint-only elsewhere signal when includeUnattributed is set", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]:
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "CHECKPOINT",
          content: "Workspace: /home/andy/Projects/Other",
        }) + "\n",
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root, includeUnattributed: true })
      const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Example")
      expect(sessions).toHaveLength(1)
      expect(sessions[0]?.projectID).toBe("antigravity:unattributed")
    } finally {
      await temp.cleanup()
    }
  })

  it("excludes a transcript that mentions a directory not in history", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]:
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "working in /home/andy/Projects/Other",
        }) + "\n",
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root, includeUnattributed: true })
      const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Example")
      expect(sessions).toHaveLength(1)
      expect(sessions[0]?.projectID).toBe("antigravity:unattributed")
    } finally {
      await temp.cleanup()
    }
  })

  it("excludes sessions whose transcript mentions an excluded directory", async () => {
    const history = [
      JSON.stringify({ conversationId: SESSION_ONE, workspace: "/home/andy/Projects/Example" }),
      JSON.stringify({ conversationId: SESSION_TWO, workspace: "/home/andy/Projects/Example" }),
      JSON.stringify({ conversationId: SESSION_THREE, workspace: "/home/andy/Projects/Example" }),
    ].join("\n")
    const temp = await makeRoot(
      {
        [SESSION_ONE]:
          JSON.stringify({
            step_index: 1,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            content: "cd /home/andy/Projects/Example && cd /home/andy/Projects/Other",
          }) + "\n",
        [SESSION_TWO]:
          JSON.stringify({
            step_index: 1,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            content: "cd Other && ls",
          }) + "\n",
        [SESSION_THREE]:
          JSON.stringify({
            step_index: 1,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            content: "working in /home/andy/Projects/Example",
          }) + "\n",
      },
      history,
    )
    try {
      const plain = createAntigravityAdapter({ root: temp.root })
      const plainSessions = await plain.listSessions(undefined, "/home/andy/Projects/Example")
      const plainById = new Map(plainSessions.map((session) => [session.id, session]))
      expect(plainById.get(SESSION_ONE)?.projectID).toBe("antigravity:/home/andy/projects/example")

      const adapter = createAntigravityAdapter({
        root: temp.root,
        excludeDirectories: ["/home/andy/Projects/Other"],
      })
      const sessions = await adapter.listSessions(undefined, "/home/andy/Projects/Example")
      const byId = new Map(sessions.map((session) => [session.id, session]))
      expect(byId.get(SESSION_ONE)?.projectID).toBe("antigravity:unattributed")
      expect(byId.get(SESSION_TWO)?.projectID).toBe("antigravity:unattributed")
      expect(byId.get(SESSION_THREE)?.projectID).toBe("antigravity:/home/andy/projects/example")
    } finally {
      await temp.cleanup()
    }
  })

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0

  it.skipIf(isRoot)("skips an unreadable transcript and keeps the rest of the root", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]:
        '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"secret"}',
      [SESSION_TWO]:
        '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"ok"}',
    })
    const file = path.join(
      temp.root,
      "brain",
      SESSION_ONE,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    )
    try {
      await fs.chmod(file, 0o000)
      const adapter = createAntigravityAdapter({ root: temp.root })
      const sessions = await adapter.listSessions(undefined, "/tmp/project")
      expect(sessions.map((session) => session.id)).toEqual([SESSION_TWO])
      expect(await adapter.readSession(SESSION_ONE)).toEqual({ messages: [], hasRows: false })
      expect((await adapter.readSession(SESSION_TWO)).messages).toEqual([
        { type: "user", text: "ok" },
      ])
    } finally {
      await fs.chmod(file, 0o644).catch(() => {})
      await temp.cleanup()
    }
  })

  it("keeps hasRows true for a transcript with only skipped records", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]:
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "CHECKPOINT",
          content: "checkpoint",
        }) + "\n",
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      const payload = await adapter.readSession(SESSION_ONE)
      expect(payload).toEqual({ messages: [], hasRows: true })
      expect(adapter.debug.records).toBe(1)
      expect(adapter.debug.emitted).toBe(0)
      expect(adapter.debug.skippedCheckpoint).toBe(1)
    } finally {
      await temp.cleanup()
    }
  })

  it("resets debug counters when a session is missing", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]:
        '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"hello"}',
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      await adapter.readSession(SESSION_ONE)
      expect(adapter.debug.records).toBe(1)
      expect(adapter.debug.emitted).toBe(1)
      expect(await adapter.readSession("missing")).toEqual({ messages: [], hasRows: false })
      expect(adapter.debug.records).toBe(0)
      expect(adapter.debug.emitted).toBe(0)
      expect(adapter.debug.skippedCheckpoint).toBe(0)
    } finally {
      await temp.cleanup()
    }
  })

  it("prefers a non-empty transcript when deduplicating across roots", async () => {
    const first = await makeRoot({ [SESSION_ONE]: "" })
    const second = await makeRoot({
      [SESSION_ONE]:
        '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"real"}',
    })
    try {
      const adapter = createAntigravityAdapter({ root: [first.root, second.root] })
      const payload = await adapter.readSession(SESSION_ONE)
      expect(payload).toEqual({ messages: [{ type: "user", text: "real" }], hasRows: true })
      const sessions = await adapter.listSessions(undefined, "/tmp/project")
      expect(sessions).toHaveLength(1)
      expect(sessions[0]?.title).toBe("real")
    } finally {
      await first.cleanup()
      await second.cleanup()
    }
  })

  it("emits duplicate exact records once and counts them", async () => {
    const temp = await makeRoot({
      [SESSION_ONE]: [
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" }),
        JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" }),
        JSON.stringify({ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" }),
        JSON.stringify({ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" }),
      ].join("\n"),
    })
    try {
      const adapter = createAntigravityAdapter({ root: temp.root })
      const payload = await adapter.readSession(SESSION_ONE)
      expect(payload.messages).toEqual([
        { type: "user", text: "hello" },
        { type: "user", text: "hello" },
      ])
      expect(adapter.debug.records).toBe(4)
      expect(adapter.debug.emitted).toBe(2)
      expect(adapter.debug.deduplicated).toBe(2)
    } finally {
      await temp.cleanup()
    }
  })
})
