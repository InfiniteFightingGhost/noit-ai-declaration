import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { runExport } from "../export.ts"
import { runCheck } from "../check.ts"
import { loadConfig } from "../config.ts"
import { createFakeContext } from "./helpers.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(here, "fixtures", "basic")
const EXPECTED = path.join(FIXTURE, "expected")
// Fixed temp path: the manifest embeds sha256 hashes of files that contain the
// project directory, so a random path would make the manifest non-deterministic.
const TMP = path.join(os.tmpdir(), "noit-golden-test")
const EXPORT = path.join(TMP, ".noit", "export", "AI")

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

function references(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(match[1])) continue
    found.add(match[1].replace(/^\.\//, ""))
  }
  for (const match of text.matchAll(/`([^`\s]+\.(?:txt|md|json|diff))`/g)) {
    found.add(match[1].replace(/^\.\//, ""))
  }
  return [...found]
}

// The export embeds timestamps in evidence headers, manifest.json and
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

    const actualFiles = await listFiles(EXPORT)
    const expectedFiles = await listFiles(EXPECTED)

    expect(actualFiles, "file list mismatch").toEqual(expectedFiles)

    for (const rel of expectedFiles) {
      const actual = await fs.readFile(path.join(EXPORT, rel), "utf8")
      const expected = await fs.readFile(path.join(EXPECTED, rel), "utf8")
      if (actual !== expected) {
        throw new Error(`content mismatch in ${rel}\n${firstDiff(actual, expected)}`)
      }
    }
  })

  it("emits the official form structure and keeps references inside the package", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const declaration = await fs.readFile(path.join(EXPORT, "declaration.md"), "utf8")
    for (const marker of [
      "ПРИЛОЖЕНИЕ 5",
      "ДЕКЛАРАЦИЯ за използване на средства с изкуствен интелект (ИИ)",
      "Долуподписаният",
      "ЕГН",
      "| Област на използване | Да | Не |",
      "Разработване на проекта “ идеи, код, данни, визуални и други материали",
      "Декларираме, че посочените сведения са верни и пълни.",
      "| Име на участника | Дата | Подпис |",
      "Подписват всички участници",
    ]) {
      expect(declaration, marker).toContain(marker)
    }
    expect(declaration).not.toContain("Раздел V")

    const karta = await fs.readFile(path.join(EXPORT, "karta-A01.md"), "utf8")
    for (const marker of [
      "Карта №: 1",
      "1 Идентификация и достъп",
      "2 Роля в проекта",
      "3 Условия за повторение и проверка",
      "Не включвайте пароли, API ключове",
    ]) {
      expect(karta, marker).toContain(marker)
    }

    const record = await fs.readFile(path.join(EXPORT, "records-B01.md"), "utf8")
    for (const marker of [
      "1 Задача и входни материали",
      "2 Резултат и собствен принос",
      "3 Стъпки за възпроизвеждане",
      "| Стъпка | Действие и вход | Очакван резултат или проверка |",
      "Конкретна задача",
      "Заявки и уточнения",
      "Подаден контекст и файлове",
      "Получен резултат",
      "Използване в проекта",
      "Собствена работа",
      "Проверка на резултата",
      "Ограничения и допустими разлики",
      "Не се изисква дословно идентичен нов отговор",
    ]) {
      expect(record, marker).toContain(marker)
    }

    const section = await fs.readFile(path.join(EXPORT, "section-V.md"), "utf8")
    expect(section.startsWith("# Раздел В")).toBe(true)
    expect(section).toContain("| № | Файл или папка | Съдържание и свързан запис |")
    for (const row of ["В01", "В02", "В03", "В04", "В05", "В06"]) {
      expect(section, row).toContain(`| ${row} |`)
    }
    expect(section).toContain("Правила за попълване")
    expect(section).toContain("Проверка преди предаване")

    const refs = new Set([...references(record), ...references(section)])
    expect(refs.size).toBeGreaterThan(0)
    for (const ref of refs) {
      const resolved = path.resolve(EXPORT, ref)
      const relative = path.relative(EXPORT, resolved)
      expect(relative.startsWith("..") || path.isAbsolute(relative), ref).toBe(false)
      await expect(fs.access(resolved), ref).resolves.toBeUndefined()
    }
  })

  it("checker rejects a record that loses an official subsection or reference", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const passing = await runCheck(ctx, config)
    expect(passing.passed).toBe(true)

    const recordFile = path.join(EXPORT, "records-B01.md")
    const record = await fs.readFile(recordFile, "utf8")
    await fs.writeFile(
      recordFile,
      record
        .replace("## 2 Резултат и собствен принос", "## Резултати")
        .replaceAll("requests/B01.txt", "requests/missing.txt"),
      "utf8",
    )

    const broken = await runCheck(ctx, config)
    expect(broken.passed).toBe(false)
    const sectionB = broken.items.find((item) => item.id === "section-b")
    expect(sectionB?.passed).toBe(false)
    expect(sectionB?.detail).toContain("липсва блок")
    expect(sectionB?.detail).toContain("requests/missing.txt")
  })

  it("checker ignores filenames quoted from the transcript", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const recordFile = path.join(EXPORT, "records-B01.md")
    const record = await fs.readFile(recordFile, "utf8")
    await fs.writeFile(
      recordFile,
      record.replace(
        "„I will help you test the export pipeline.“",
        "„I will help you test the export pipeline; see [CONTRIBUTING.md](CONTRIBUTING.md) and `docs/optimizations.md`. “",
      ),
      "utf8",
    )

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(true)
    const sectionB = result.items.find((item) => item.id === "section-b")
    expect(sectionB?.passed).toBe(true)
  })

  it("checker rejects a deliberate broken reference", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const recordFile = path.join(EXPORT, "records-B01.md")
    const record = await fs.readFile(recordFile, "utf8")
    await fs.writeFile(
      recordFile,
      record.replace(
        "Виж [requests/B01.txt](requests/B01.txt)",
        "Виж [requests/missing.txt](requests/missing.txt)",
      ),
      "utf8",
    )

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(false)
    const sectionB = result.items.find((item) => item.id === "section-b")
    expect(sectionB?.passed).toBe(false)
    expect(sectionB?.detail).toContain("requests/missing.txt")
  })

  it("checker rejects a broken path in a Раздел В table row", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const sectionFile = path.join(EXPORT, "section-V.md")
    const section = await fs.readFile(sectionFile, "utf8")
    await fs.writeFile(
      sectionFile,
      section.replace("`requests/B01.txt`", "`requests/missing.txt`"),
      "utf8",
    )

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(false)
    const sectionC = result.items.find((item) => item.id === "section-c")
    expect(sectionC?.passed).toBe(false)
    expect(sectionC?.detail).toContain("requests/missing.txt")
  })

  it("redacts secrets in the packaged evidence with labelled placeholders", async () => {
    const ctx = createFakeContext(TMP)
    const secret = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz012345"
    const sessionFile = path.join(TMP, ".noit", "raw", "sessions", "ses_abc123.json")
    const session = JSON.parse(await fs.readFile(sessionFile, "utf8")) as {
      messages: { text?: string }[]
    }
    session.messages[0].text = `Use this key ${secret} for the test.`
    await fs.writeFile(sessionFile, JSON.stringify(session, null, 2), "utf8")

    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const evidence = await fs.readFile(path.join(EXPORT, "requests", "B01.txt"), "utf8")
    expect(evidence).not.toContain(secret)
    expect(evidence).toContain("[REDACTED:openai-key]")

    const report = JSON.parse(
      await fs.readFile(path.join(EXPORT, "redaction-report.json"), "utf8"),
    ) as { total: number }
    expect(report.total).toBeGreaterThan(0)
  })

  it("re-exports without stale evidence and lists every current file in Раздел В", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const first = await listFiles(EXPORT)
    expect(first).toContain("requests/B02.txt")
    expect(first).toContain("records-B02.md")

    config.export.records = [
      { id: "B01", title: "Only record", task: "Only record", sessionIDs: ["ses_abc123", "ses_def456"] },
    ]
    await fs.writeFile(path.join(TMP, ".noit", "records", "index.json"), "[]", "utf8")
    await runExport(ctx, config)

    const files = await listFiles(EXPORT)
    for (const stale of ["requests/B02.txt", "outputs/B02.txt", "inputs/B02.txt", "records-B02.md"]) {
      expect(files, stale).not.toContain(stale)
    }

    const section = await fs.readFile(path.join(EXPORT, "section-V.md"), "utf8")
    for (const rel of files) {
      if (/\/index\.md$/.test(rel)) continue
      const isInventory =
        /^(?:requests|outputs|inputs|changes|tests)\//.test(rel) ||
        /^karta-A.*\.md$/.test(rel) ||
        /^records-B.*\.md$/.test(rel) ||
        rel === "declaration.md"
      if (!isInventory) continue
      expect(section, rel).toContain(`\`${rel}\``)
    }

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(true)
  })

  it("checker scans .txt evidence for secrets", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const evidence = path.join(EXPORT, "requests", "B01.txt")
    const secret = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz012345"
    await fs.writeFile(evidence, `${await fs.readFile(evidence, "utf8")}\n${secret}\n`, "utf8")

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(false)
    const secrets = result.items.find((item) => item.id === "secrets")
    expect(secrets?.passed).toBe(false)
    expect(secrets?.detail).toContain("requests/B01.txt")
  })

  it("checker rejects duplicate or renumbered Раздел В ids", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const sectionFile = path.join(EXPORT, "section-V.md")
    const section = await fs.readFile(sectionFile, "utf8")
    await fs.writeFile(sectionFile, section.replace("| В02 |", "| В01 |"), "utf8")

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(false)
    const item = result.items.find((entry) => entry.id === "section-c")
    expect(item?.passed).toBe(false)
    expect(item?.detail).toContain("очаква се „В02“")
  })

  it("checker rejects a declaration without the area table header", async () => {
    const ctx = createFakeContext(TMP)
    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const declarationFile = path.join(EXPORT, "declaration.md")
    const declaration = await fs.readFile(declarationFile, "utf8")
    await fs.writeFile(declarationFile, declaration.replace("| Област на използване | Да | Не |\n", ""), "utf8")

    const result = await runCheck(ctx, config)
    expect(result.passed).toBe(false)
    const item = result.items.find((entry) => entry.id === "main-form")
    expect(item?.passed).toBe(false)
    expect(item?.detail).toContain("таблицата на областите")
  })

  it("does not add an auto record for a session covered by a manual record", async () => {
    const ctx = createFakeContext(TMP)
    const sessionFile = path.join(TMP, ".noit", "raw", "sessions", "ses_def456.json")
    const session = {
      session: { title: "Test Session Two" },
      messages: [
        { type: "user", text: "Do the work." },
        {
          type: "assistant",
          content: Array.from({ length: 5 }, (_, index) => ({
            type: "tool",
            name: "bash",
            state: { status: "completed", input: { command: `echo step-${index}` } },
          })),
        },
      ],
    }
    await fs.writeFile(sessionFile, JSON.stringify(session, null, 2), "utf8")

    const config = await loadConfig(ctx)
    await runExport(ctx, config)

    const files = await listFiles(EXPORT)
    expect(files).toContain("records-B02.md")
    expect(files).toContain("requests/B02.txt")
    expect(files).not.toContain("records-B03.md")
    expect(files).not.toContain("requests/B03.txt")
    const section = await fs.readFile(path.join(EXPORT, "section-V.md"), "utf8")
    expect(section).not.toContain("requests/B03.txt")
  })
})
