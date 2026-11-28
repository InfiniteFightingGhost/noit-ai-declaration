import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadConfig } from "../config.ts"
import type { PluginContext } from "../types.ts"
import { createFakeContext } from "./helpers.ts"

function withOptions(ctx: PluginContext, options: unknown): PluginContext {
  return { ...ctx, options } as unknown as PluginContext
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2), "utf8")
}

describe("loadConfig layer precedence", () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "noit-config-"))
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  const baseFile = (): string => path.join(dir, ".noit", "config.json")
  const localFile = (): string => path.join(dir, ".noit", "config.local.json")

  it("prefers options over local over base for the harness version", async () => {
    await writeJson(baseFile(), {
      schema: "noit-config/2",
      environment: { harnessVersion: "base-1.0.0" },
    })
    await writeJson(localFile(), {
      schema: "noit-local/1",
      environment: { opencodeVersion: "local-2.0.0" },
    })
    const ctx = withOptions(createFakeContext(dir), {
      environment: { opencodeVersion: "options-3.0.0" },
    })

    const config = await loadConfig(ctx)

    expect(config.environment.harnessVersion).toBe("options-3.0.0")
  })

  it("falls back to the local legacy opencodeVersion when options omit it", async () => {
    await writeJson(baseFile(), {
      schema: "noit-config/2",
      environment: { harnessVersion: "base-1.0.0" },
    })
    await writeJson(localFile(), {
      schema: "noit-local/1",
      environment: { opencodeVersion: "local-2.0.0" },
    })

    const config = await loadConfig(createFakeContext(dir))

    expect(config.environment.harnessVersion).toBe("local-2.0.0")
  })

  it("uses a legacy opencodeVersion when harnessVersion is absent", async () => {
    await writeJson(baseFile(), {
      schema: "noit-config/2",
      environment: { opencodeVersion: "legacy-0.9.0" },
    })

    const config = await loadConfig(createFakeContext(dir))

    expect(config.environment.harnessVersion).toBe("legacy-0.9.0")
  })
})

describe("loadConfig template rendering", () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "noit-config-"))
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  it("renders the configured harness name into a fresh base config", async () => {
    const ctx = withOptions(createFakeContext(dir), {
      environment: { harnessName: "claude" },
    })

    const config = await loadConfig(ctx)

    expect(config.environment.harnessName).toBe("claude")
    expect(config.manual.provider).toBe("claude")
    const writtenBase = JSON.parse(
      await fs.readFile(path.join(dir, ".noit", "config.json"), "utf8"),
    ) as { environment: { harnessName: string } }
    expect(writtenBase.environment.harnessName).toBe("claude")
    const writtenLocal = JSON.parse(
      await fs.readFile(path.join(dir, ".noit", "config.local.json"), "utf8"),
    ) as { manual: { provider: string } }
    expect(writtenLocal.manual.provider).toBe("claude")
  })

  it("renders the base harness name into a fresh local config", async () => {
    await writeJson(path.join(dir, ".noit", "config.json"), {
      schema: "noit-config/2",
      environment: { harnessName: "claude" },
    })

    const config = await loadConfig(createFakeContext(dir))

    expect(config.manual.provider).toBe("claude")
  })

  it("keeps opencode as the default harness name", async () => {
    const config = await loadConfig(createFakeContext(dir))

    expect(config.environment.harnessName).toBe("opencode")
    expect(config.manual.provider).toBe("opencode")
  })
})
