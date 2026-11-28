import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  registerAdapter,
  registeredAdapters,
  resolveAdapter,
  unregisterAdapter,
  type HarnessAdapter,
  type SessionMeta,
  type SessionPayload,
} from "../adapter.ts"
import { runBackfill } from "../backfill.ts"
import type { NoitConfig, PluginContext } from "../types.ts"

interface AdapterCalls {
  detect: number
  listSessions: number
  findSession: number
  readSession: number
  projectIdsForDirectory: number
}

function createFakeAdapter(directory: string): HarnessAdapter & { calls: AdapterCalls } {
  const calls: AdapterCalls = {
    detect: 0,
    listSessions: 0,
    findSession: 0,
    readSession: 0,
    projectIdsForDirectory: 0,
  }
  const session: SessionMeta = {
    id: "ses_fake",
    title: "Fake session",
    projectID: "proj_test",
    directory,
    time: { created: 1, updated: 2 },
    source: "session_v2",
  }
  const payload: SessionPayload = {
    messages: [{ type: "user", text: "hello from fake adapter" }],
    hasRows: true,
  }
  const adapter: HarnessAdapter = {
    id: "fake",
    name: "Fake",
    version: "1.0.0",
    capabilities: {
      listSessions: true,
      findSession: true,
      readSession: true,
      projectIds: true,
    },
    detect() {
      calls.detect += 1
      return true
    },
    normalizeDirectory(value) {
      return (value ?? "").replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
    },
    async listSessions() {
      calls.listSessions += 1
      return [session]
    },
    async findSession(sessionId) {
      calls.findSession += 1
      return sessionId === session.id ? session : undefined
    },
    async readSession(sessionId) {
      calls.readSession += 1
      return sessionId === session.id ? payload : { messages: [], hasRows: false }
    },
    async projectIdsForDirectory() {
      calls.projectIdsForDirectory += 1
      return ["proj_test"]
    },
  }
  return Object.assign(adapter, { calls })
}

describe("HarnessAdapter seam", () => {
  let tmp: string
  let fake: ReturnType<typeof createFakeAdapter>

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "noit-adapter-"))
    fake = createFakeAdapter(tmp)
    registerAdapter(fake)
  })

  afterEach(async () => {
    unregisterAdapter(fake.id)
    await fs.rm(tmp, { recursive: true, force: true })
  })

  it("resolves the registered adapter", () => {
    expect(resolveAdapter()).toBe(fake)
    expect(registeredAdapters().map((adapter) => adapter.id)).toContain("opencode")
  })

  it("routes backfill session reads through the adapter", async () => {
    const ctx = {
      location: { directory: tmp, project: { id: "proj_test" } },
      session: {},
      storage: { get: async () => undefined, set: async () => {} },
    } as unknown as PluginContext
    const config = {
      schema: "noit-config/2",
      project: { name: "Test", directory: tmp },
      environment: {
        harnessName: "Fake",
        harnessVersion: "1.0.0",
        plugin: "noit",
        pluginVersion: "0.1.0",
      },
      manual: {},
      participants: [],
      export: { records: [], includeKarta: false, includeDeclaration: false, public: false },
      backfill: { sync: false, limit: 100, concurrency: 1, projectId: "proj_test", directory: tmp },
    } as unknown as NoitConfig

    const summary = await runBackfill(ctx, config, { force: true })

    expect(summary.imported).toBe(1)
    expect(fake.calls.listSessions).toBe(1)
    expect(fake.calls.readSession).toBe(1)
    expect(fake.calls.projectIdsForDirectory).toBe(1)

    const raw = path.join(tmp, ".noit", "raw", "sessions")
    const json = JSON.parse(await fs.readFile(path.join(raw, "ses_fake.json"), "utf8")) as {
      messages: Array<{ text?: string }>
    }
    expect(json.messages[0]?.text).toBe("hello from fake adapter")
    const index = JSON.parse(await fs.readFile(path.join(raw, "index.json"), "utf8")) as {
      sessions: Array<{ id: string }>
    }
    expect(index.sessions.map((session) => session.id)).toEqual(["ses_fake"])
  })
})
