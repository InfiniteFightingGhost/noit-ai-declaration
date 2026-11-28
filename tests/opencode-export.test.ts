import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { makeStandaloneContext } from "../scripts/standalone-context.ts"
import { parseArgs } from "../scripts/opencode-export.ts"

const STANDARD_DB = path.join(os.homedir(), ".local", "share", "opencode", "opencode.db")

describe("opencode-export argument parsing", () => {
  let previousDb: string | undefined

  beforeEach(() => {
    previousDb = process.env.OPENCODE_DB
    delete process.env.OPENCODE_DB
  })

  afterEach(() => {
    if (previousDb === undefined) delete process.env.OPENCODE_DB
    else process.env.OPENCODE_DB = previousDb
  })

  it("requires --directory", () => {
    expect(() => parseArgs([])).toThrow("--directory is required")
  })

  it("resolves paths and defaults the project directory to the output directory", () => {
    const args = parseArgs(["--directory", "out/nested"])

    expect(args.directory).toBe(path.resolve("out/nested"))
    expect(args.projectDirectory).toBe(path.resolve("out/nested"))
    expect(args.db).toBe(STANDARD_DB)
    expect(args.help).toBe(false)
  })

  it("accepts an explicit project directory and database", () => {
    const args = parseArgs([
      "--directory",
      "out",
      "--project-directory",
      "project",
      "--db",
      "custom.db",
    ])

    expect(args.directory).toBe(path.resolve("out"))
    expect(args.projectDirectory).toBe(path.resolve("project"))
    expect(args.db).toBe(path.resolve("custom.db"))
  })

  it("defaults the database to $OPENCODE_DB", () => {
    process.env.OPENCODE_DB = "/tmp/from-env.db"

    expect(parseArgs(["--directory", "out"]).db).toBe("/tmp/from-env.db")
  })

  it("rejects unknown arguments", () => {
    expect(() => parseArgs(["--directory", "out", "--nope"])).toThrow(
      "Unknown argument: --nope",
    )
  })
})

describe("standalone context shim", () => {
  it("exposes the location, app version and an in-memory storage", async () => {
    const directory = path.resolve("/tmp/noit-standalone")
    const ctx = makeStandaloneContext(directory, {
      idPrefix: "opencode",
      appVersion: "opencode-standalone",
    })

    expect(ctx.location.directory).toBe(directory)
    expect(ctx.location.project?.id?.startsWith("opencode:")).toBe(true)
    expect(ctx.app.version).toBe("opencode-standalone")

    expect(await ctx.storage.get("missing")).toBeUndefined()
    await ctx.storage.set("key", { value: 1 })
    expect(await ctx.storage.get("key")).toEqual({ value: 1 })
    await ctx.storage.remove("key")
    expect(await ctx.storage.get("key")).toBeUndefined()
    expect(await ctx.storage.scan({ prefix: "" })).toEqual({ entries: [] })

    const vcs = ctx.vcs as unknown as { diff: () => Promise<unknown> }
    await expect(vcs.diff()).rejects.toThrow(
      "VCS is unavailable in the standalone exporter",
    )
  })
})
