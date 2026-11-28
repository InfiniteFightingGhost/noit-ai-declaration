import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { runExport } from "../export.ts"
import { loadConfig } from "../config.ts"
import { createFakeContext } from "./helpers.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(here, "fixtures", "basic")
const EXPECTED = path.join(FIXTURE, "expected")
// Fixed temp path: the manifest embeds sha256 hashes of files that contain the
// project directory, so a random path would make the manifest non-deterministic.
const TMP = path.join(os.tmpdir(), "noit-golden-test")

async function copyDir(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true })
  for (const entry of await fs.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) await copyDir(from, to)
    else await fs.copyFile(from, to)
  }
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)))
    else out.push(path.relative(base, full).replaceAll("\\", "/"))
  }
  return out.sort()
}

function firstDiff(actual: string, expected: string): string {
  const aLines = actual.split("\n")
  const eLines = expected.split("\n")
  const max = Math.max(aLines.length, eLines.length)
  for (let i = 0; i < max; i++) {
    if (aLines[i] !== eLines[i]) {
      return `line ${i + 1}:\n  expected: ${JSON.stringify(eLines[i])}\n  actual:   ${JSON.stringify(aLines[i])}`
    }
  }
  return "no line difference"
}

// The export embeds timestamps in headers, manifest.json and
// redaction-report.json. Freezing the clock keeps them stable; we do not edit
// source. The fixed TMP path keeps the manifest hashes stable too.
describe("runExport golden", () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"))
    await fs.rm(TMP, { recursive: true, force: true })
    await fs.mkdir(TMP, { recursive: true })
    await copyDir(path.join(FIXTURE, ".noit"), path.join(TMP, ".noit"))
    const configPath = path.join(TMP, ".noit", "config.json")
    const configText = await fs.readFile(configPath, "utf8")
    await fs.writeFile(configPath, configText.replaceAll("{{PROJECT_DIRECTORY}}", TMP), "utf8")
  })

  afterEach(async () => {
    vi.useRealTimers()
    await fs.rm(TMP, { recursive: true, force: true })
  })

  it("matches the expected output byte-for-byte", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const base = path.join(TMP, ".noit", "export", "AI")
    const actualFiles = await listFiles(base)
    const expectedFiles = await listFiles(EXPECTED)

    expect(actualFiles, "file list mismatch").toEqual(expectedFiles)

    for (const rel of expectedFiles) {
      const actual = await fs.readFile(path.join(base, rel), "utf8")
      const expected = await fs.readFile(path.join(EXPECTED, rel), "utf8")
      if (actual !== expected) {
        throw new Error(`content mismatch in ${rel}\n${firstDiff(actual, expected)}`)
      }
    }
  })
})
