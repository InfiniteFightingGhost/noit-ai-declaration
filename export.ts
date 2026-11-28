import { promises as fs } from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import type {
  ExportSummary,
  LogEntry,
  NoitConfig,
  PluginContext,
  RawSession,
  RecordEntry,
  RecordSpec,
  ToolInfo,
} from "./types.ts"
import {
  NOT_APPLICABLE,
  UNKNOWN,
  ensureDir,
  exportDir,
  isUnknown,
  logFile,
  noitRoot,
  pathExists,
  rawSessionsDir,
  recordsFile,
} from "./config.ts"
import { makeCollector, redact, type RedactionCollector } from "./redact.ts"
import {
  APPENDIX,
  AREA_HEADING,
  AREA_ROWS,
  AREA_TABLE_HEADER,
  CARD_NUMBER_LABEL,
  DECLARATION_FOOTNOTE,
  DECLARATION_TITLE,
  DECLARATIONS_PARAGRAPH,
  PROJECT_VERSION_LABEL,
  RECORD_NUMBER_LABEL,
  RECORD_PERIOD_LABEL,
  ROLE_OPTIONS,
  SECTION_A_GROUPS,
  SECTION_A_HINTS,
  SECTION_A_INTRO,
  SECTION_A_NOTE,
  SECTION_A_TITLE,
  SECTION_B_FIELDS,
  SECTION_B_GROUPS,
  SECTION_B_INTRO,
  SECTION_B_REPRO_NOTE,
  SECTION_B_STEPS_HEADER,
  SECTION_B_STEPS_INTRO,
  SECTION_B_TITLE,
  SECTION_V_CHECKLIST,
  SECTION_V_FILL_RULES,
  SECTION_V_INTRO,
  SECTION_V_PATHS_NOTE,
  SECTION_V_SUBHEADINGS,
  SECTION_V_TABLE_HEADER,
  SECTION_V_TITLE,
  SIGN_HEADER,
  declarationPreamble,
} from "./form.ts"

const MAX_SNIPPET = 700

export async function readRecords(ctx: PluginContext): Promise<RecordEntry[]> {
  const file = recordsFile(ctx)
  if (!(await pathExists(file))) return []
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"))
    return Array.isArray(parsed) ? (parsed as RecordEntry[]) : []
  } catch {
    return []
  }
}

export async function writeRecords(ctx: PluginContext, records: RecordEntry[]): Promise<void> {
  const file = recordsFile(ctx)
  await ensureDir(path.dirname(file))
  await fs.writeFile(file, JSON.stringify(records, null, 2), "utf8")
}

export function nextRecordId(records: RecordEntry[]): string {
  return `B${String(records.length + 2).padStart(2, "0")}`
}

function statusLabel(status: unknown): string {
  if (status === "pending") return "чакащ"
  if (status === "completed") return "завършен"
  if (status === "error") return "грешка"
  return "?"
}

interface ManualRecordPlan {
  id: string
  order: number
  record: RecordEntry
}

function recordTimestamp(record: RecordEntry): number {
  if (typeof record.startedAt !== "string") return Number.POSITIVE_INFINITY
  const ms = Date.parse(record.startedAt)
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY
}

function planManualRecords(records: RecordEntry[], used: Set<string>): ManualRecordPlan[] {
  const sorted = records
    .filter(
      (record): record is RecordEntry =>
        Boolean(record) && typeof record === "object" && typeof record.title === "string",
    )
    .sort((a, b) => {
      const delta = recordTimestamp(a) - recordTimestamp(b)
      if (Number.isFinite(delta) && delta !== 0) return delta
      return String(a.id ?? "").localeCompare(String(b.id ?? ""))
    })
  const plans: ManualRecordPlan[] = []
  sorted.forEach((record, index) => {
    const stored =
      typeof record.id === "string" && /^B\d{2,}$/.test(record.id) ? record.id : undefined
    let id: string
    if (stored !== undefined && !used.has(stored)) {
      id = stored
      used.add(stored)
    } else {
      id = nextAutoId(used)
    }
    plans.push({ id, order: index, record })
  })
  return plans
}

export async function readLog(ctx: PluginContext): Promise<LogEntry[]> {
  const file = logFile(ctx)
  if (!(await pathExists(file))) return []
  try {
    const text = await fs.readFile(file, "utf8")
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as LogEntry
        } catch {
          return undefined
        }
      })
      .filter((entry): entry is LogEntry => Boolean(entry))
  } catch {
    return []
  }
}

export async function readRawSessions(ctx: PluginContext): Promise<RawSession[]> {
  const dir = rawSessionsDir(ctx)
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const ids = names
    .filter((name) => name.endsWith(".json") && name !== "index.json")
    .map((name) => name.slice(0, -".json".length))
  const out: RawSession[] = []
  for (const id of ids) {
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), "utf8"))
      const messages = Array.isArray(parsed) ? parsed : Array.isArray(parsed.messages) ? parsed.messages : []
      const title = parsed.session?.title ?? parsed.title ?? id
      out.push({ id, title, messages })
    } catch {
      try {
        const text = await fs.readFile(path.join(dir, `${id}.jsonl`), "utf8")
        const messages = text
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line)
            } catch {
              return undefined
            }
          })
          .filter((value) => value !== undefined)
        out.push({ id, title: id, messages })
      } catch {}
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

function truncate(value: string, max: number): string {
  const normalized = (value ?? "").replace(/\s+/g, " ").trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}…`
}

function userTexts(messages: unknown[]): string[] {
  const out: string[] = []
  for (const message of messages) {
    const item = message as { type?: string; text?: unknown }
    if (item?.type === "user" && typeof item.text === "string") out.push(item.text)
  }
  return out
}

function assistantTexts(messages: unknown[]): string[] {
  const out: string[] = []
  for (const message of messages) {
    const item = message as { type?: string; content?: unknown }
    if (item?.type !== "assistant" || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      const piece = part as { type?: string; text?: unknown }
      if (piece?.type === "text" && typeof piece.text === "string") out.push(piece.text)
    }
  }
  return out
}

function toolInputs(messages: unknown[]): { name: string; input: unknown }[] {
  const out: { name: string; input: unknown }[] = []
  for (const message of messages) {
    const item = message as { type?: string; content?: unknown }
    if (item?.type !== "assistant" || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      const piece = part as { type?: string; name?: string; tool?: string; state?: { input?: unknown }; input?: unknown }
      if (piece?.type === "tool") {
        out.push({
          name: piece.name ?? piece.tool ?? "инструмент",
          input: piece.state?.input ?? piece.input ?? {},
        })
      }
    }
  }
  return out
}

async function writeRedacted(
  collector: RedactionCollector,
  file: string,
  content: string,
  written: string[],
): Promise<void> {
  const result = redact(content)
  collector.add(result)
  await fs.writeFile(file, result.text, "utf8")
  written.push(file)
}

const MANUAL = "«попълнете ръчно»"

const DOTS = {
  name: "……………………………………………………………",
  egn: "………………",
  klass: "………",
  school: "………………………………………………………………………",
  city: ".………………………………",
  project: "…………",
  sign: "……………………",
} as const

/** Official forms use Cyrillic А/Б for card and record ids; files stay ASCII. */
function displayId(id: string): string {
  return id.replace(/^B/, "Б").replace(/^A/, "А")
}

function cardNumber(id: string): string {
  const digits = id.replace(/^A/i, "").replace(/\D/g, "")
  return digits.length > 0 ? String(Number.parseInt(digits, 10)) : "1"
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || isUnknown(trimmed)) return undefined
  return trimmed
}

function knownText(value: unknown, fallback: string): string {
  return textValue(value) ?? fallback
}

function participantNames(config: NoitConfig): string {
  const names = (config.participants ?? [])
    .map((participant) => textValue(participant?.name))
    .filter((value): value is string => value !== undefined)
  if (names.length > 0) return names.join(", ")
  return textValue(config.manual.participants) ?? textValue(config.manual.author) ?? MANUAL
}

function recordsValue(recordIds: string[]): string {
  const ids = recordIds.filter((id) => typeof id === "string" && id.trim().length > 0)
  return ids.length > 0 ? ids.map(displayId).join(", ") : SECTION_A_HINTS.records
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
}

function fenced(text: string): string {
  return ["````", text.replace(/\r\n/g, "\n"), "````"].join("\n")
}

function header(title: string, config: NoitConfig): string {
  return [
    `# ${title}`,
    "",
    `- Проект: ${config.project.name}`,
    `- Директория: ${config.project.directory}`,
    `- Генерирано: ${new Date().toISOString()}`,
    `- Плъгин: ${config.environment.plugin}@${config.environment.pluginVersion} (${config.environment.harnessName} ${config.environment.harnessVersion})`,
    "",
  ].join("\n")
}

interface EvidenceTarget {
  id: string
  sessions: RawSession[]
}

function sessionHeading(session: RawSession): string {
  return `## Сесия ${session.id} — ${session.title ?? UNKNOWN}`
}

function requestsDocument(id: string, sessions: RawSession[], config: NoitConfig): string {
  const lines = [header(`Заявки — запис ${displayId(id)}`, config)]
  if (sessions.length === 0) {
    lines.push(`- ${NOT_APPLICABLE}: няма внесени сесии за този запис.`, "")
    return lines.join("\n")
  }
  for (const session of sessions) {
    const texts = userTexts(session.messages)
    lines.push(sessionHeading(session), "")
    if (texts.length === 0) {
      lines.push(`- ${NOT_APPLICABLE}: няма записани потребителски заявки.`, "")
      continue
    }
    texts.forEach((text, index) => {
      lines.push(`### Заявка ${index + 1}`, "", text.replace(/\r\n/g, "\n").trim(), "")
    })
  }
  return lines.join("\n")
}

function outputsDocument(id: string, sessions: RawSession[], config: NoitConfig): string {
  const lines = [header(`Отговори — запис ${displayId(id)}`, config)]
  if (sessions.length === 0) {
    lines.push(`- ${NOT_APPLICABLE}: няма внесени сесии за този запис.`, "")
    return lines.join("\n")
  }
  for (const session of sessions) {
    const texts = assistantTexts(session.messages)
    lines.push(sessionHeading(session), "")
    if (texts.length === 0) {
      lines.push(`- ${NOT_APPLICABLE}: няма записани отговори.`, "")
      continue
    }
    texts.forEach((text, index) => {
      lines.push(`### Отговор ${index + 1}`, "", text.replace(/\r\n/g, "\n").trim(), "")
    })
  }
  return lines.join("\n")
}

function inputsDocument(
  id: string,
  sessions: RawSession[],
  log: LogEntry[],
  config: NoitConfig,
): string {
  const lines = [header(`Входни данни и извиквания на инструменти — запис ${displayId(id)}`, config)]
  if (sessions.length === 0) {
    lines.push(`- ${NOT_APPLICABLE}: няма внесени сесии за този запис.`, "")
    return lines.join("\n")
  }
  for (const session of sessions) {
    lines.push(sessionHeading(session), "")
    const calls = sessionToolCalls(session.messages)
    if (calls.length === 0) {
      lines.push(`- ${NOT_APPLICABLE}: няма записани инструменти.`, "")
    }
    calls.forEach((call, index) => {
      lines.push(`### ${index + 1}. ${call.name}`, "")
      lines.push("Вход:", "", fenced(JSON.stringify(call.input ?? {}, null, 2)), "")
      if (call.output !== undefined && call.output.length > 0) {
        lines.push("Резултат:", "", fenced(call.output.replace(/\r\n/g, "\n")), "")
      }
    })
    const logged = log.filter((entry) => entry.type === "tool" && entry.sessionID === session.id)
    if (logged.length > 0) {
      lines.push("### Дневник на инструментите (ai-log)", "")
      for (const entry of logged) {
        const state = statusLabel(entry.status)
        const payload = {
          tool: entry.tool ?? "инструмент",
          status: state,
          input: entry.input ?? {},
          result: entry.result ?? null,
          error: entry.error ?? null,
        }
        lines.push(`#### ${entry.tool ?? "инструмент"} (${state})`, "", fenced(JSON.stringify(payload, null, 2)), "")
      }
    }
    lines.push("")
  }
  return lines.join("\n")
}

/**
 * Writes the full, redacted evidence package. One TXT file per record id makes
 * every reference in Раздел Б / Раздел В resolvable inside .noit/export/AI/.
 */
async function writeEvidencePackages(
  base: string,
  targets: EvidenceTarget[],
  log: LogEntry[],
  collector: RedactionCollector,
  written: string[],
  config: NoitConfig,
): Promise<void> {
  const requestsDir = path.join(base, "requests")
  const outputsDir = path.join(base, "outputs")
  const inputsDir = path.join(base, "inputs")
  const requestsIndex = [header("Заявки към ИИ", config)]
  const outputsIndex = [header("Отговори от ИИ", config)]
  const inputsIndex = [header("Входни данни и извиквания на инструменти", config)]

  for (const target of targets) {
    const name = `${target.id}.txt`
    await writeRedacted(
      collector,
      path.join(requestsDir, name),
      requestsDocument(target.id, target.sessions, config),
      written,
    )
    await writeRedacted(
      collector,
      path.join(outputsDir, name),
      outputsDocument(target.id, target.sessions, config),
      written,
    )
    await writeRedacted(
      collector,
      path.join(inputsDir, name),
      inputsDocument(target.id, target.sessions, log, config),
      written,
    )
    const label = `запис ${displayId(target.id)}`
    const sessions = target.sessions.map((session) => session.id).join(", ")
    requestsIndex.push(`## ${label}`, "", `- [Пълни заявки](./${name})`, sessions ? `- Сесии: ${sessions}` : `- ${NOT_APPLICABLE}: няма сесии.`, "")
    outputsIndex.push(`## ${label}`, "", `- [Пълни отговори](./${name})`, sessions ? `- Сесии: ${sessions}` : `- ${NOT_APPLICABLE}: няма сесии.`, "")
    inputsIndex.push(`## ${label}`, "", `- [Пълни входни данни](./${name})`, sessions ? `- Сесии: ${sessions}` : `- ${NOT_APPLICABLE}: няма сесии.`, "")
  }

  await writeRedacted(collector, path.join(requestsDir, "index.md"), requestsIndex.join("\n"), written)
  await writeRedacted(collector, path.join(outputsDir, "index.md"), outputsIndex.join("\n"), written)
  await writeRedacted(collector, path.join(inputsDir, "index.md"), inputsIndex.join("\n"), written)
}

async function generateChanges(
  ctx: PluginContext,
  collector: RedactionCollector,
  written: string[],
  dir: string,
  config: NoitConfig,
): Promise<void> {
  const lines = [header("Собствени промени", config)]
  let diffText = ""
  try {
    const output = (await ctx.vcs.diff({ mode: "working", context: 3 })) as unknown as {
      data?: { file: string; patch: string; additions: number; deletions: number; status: string }[]
    }
    const files = output?.data ?? []
    lines.push(`Открити файлове: ${files.length}`, "")
    for (const file of files) {
      lines.push(`- [${file.status}] ${file.file} (+${file.additions}/-${file.deletions})`)
      diffText += `\n### ${file.file}\n\n\`\`\`diff\n${file.patch}\n\`\`\`\n`
    }
    if (files.length === 0) lines.push(`- ${NOT_APPLICABLE}: няма промени в работното дърво.`, "")
  } catch {
    lines.push(`- ${UNKNOWN}: VCS информацията не е налична.`, "")
  }
  await writeRedacted(collector, path.join(dir, "index.md"), lines.join("\n"), written)
  await writeRedacted(collector, path.join(dir, "working.diff"), diffText, written)
}

async function generateTests(
  log: LogEntry[],
  collector: RedactionCollector,
  written: string[],
  dir: string,
  config: NoitConfig,
): Promise<void> {
  const testCalls = log.filter((entry) => {
    if (entry.type !== "tool") return false
    const name = `${entry.tool ?? ""} ${JSON.stringify(entry.input ?? {})}`.toLowerCase()
    return name.includes("test") || name.includes("pytest") || name.includes("jest") || name.includes("vitest")
  })
  const lines = [
    header("Тестове и ограничения", config),
    "## Изпълнени проверки",
    "",
  ]
  if (testCalls.length === 0) {
    lines.push(`- ${UNKNOWN}: не са открити автоматично разпознати тестови изпълнения.`, "")
  } else {
    for (const call of testCalls) {
      lines.push(`- [${statusLabel(call.status)}] ${truncate(JSON.stringify(call.input ?? {}), MAX_SNIPPET)}`)
    }
    lines.push("")
  }
  lines.push("## Ограничения", "", `- ${UNKNOWN}: опишете ръчно ограниченията на решението.`, "")
  await writeRedacted(collector, path.join(dir, "limitations.md"), lines.join("\n"), written)
}

interface KartaData {
  id: string
  name: string
  provider: string
  model: string
  address: string
  usage: string
  period: string
  users: string
  checkedRoles: Set<string>
  goals: string
  records: string
  settings: string
  environment: string
  access: string
  serviceChanges: string
  aiInProject: string
}

function roleLine(checked: Set<string>): string {
  return ROLE_OPTIONS.map((option) => `${checked.has(option) ? "☑" : "☐"} ${option}`).join(" ")
}

function kartaDocument(data: KartaData): string {
  return [
    `# ${SECTION_A_TITLE} (${displayId(data.id)})`,
    "",
    SECTION_A_INTRO,
    "",
    `${CARD_NUMBER_LABEL} ${cardNumber(data.id)}`,
    "",
    `## ${SECTION_A_GROUPS[0]}`,
    "",
    `- Наименование на инструмента и доставчик: ${data.name}; ${data.provider}`,
    `- Модел и версия: ${data.model}`,
    `- Адрес или приложение: ${data.address}`,
    `- Начин на използване: ${data.usage}`,
    `- Период на използване: ${data.period}`,
    `- Участници, използвали инструмента: ${data.users}`,
    "",
    `## ${SECTION_A_GROUPS[1]}`,
    "",
    `- Отбележете приложимото: ${roleLine(data.checkedRoles)}`,
    `- Конкретни цели и задачи: ${data.goals}`,
    `- Свързани записи за използване: ${data.records}`,
    "",
    `## ${SECTION_A_GROUPS[2]}`,
    "",
    `- Настройки и параметри: ${data.settings}`,
    `- Среда и зависимости: ${data.environment}`,
    `- Изисквания за достъп: ${data.access}`,
    `- Промени или недостъпност на услугата: ${data.serviceChanges}`,
    `- При ИИ в работещия проект: ${data.aiInProject}`,
    "",
    SECTION_A_NOTE,
    "",
  ].join("\n")
}

function generateKarta(
  config: NoitConfig,
  hasSessions: boolean,
  sessions: RawSession[],
  recordIds: string[],
): string {
  const times: number[] = []
  for (const session of sessions) {
    for (const message of session.messages) {
      const created = messageCreated(message)
      if (created !== undefined) times.push(created)
    }
  }
  times.sort((a, b) => a - b)
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
  const period =
    times.length > 0
      ? `${day(times[0])} → ${day(times[times.length - 1])} (UTC)`
      : SECTION_A_HINTS.period
  const checkedRoles = new Set<string>()
  if (hasSessions) checkedRoles.add("програмен код")
  const hasTestCalls = sessions.some((session) =>
    toolInputs(session.messages).some((call) => /test|pytest|jest|vitest/i.test(call.name)),
  )
  if (hasTestCalls) checkedRoles.add("откриване на грешки и тестове")
  const model = textValue(config.manual.model)
  return kartaDocument({
    id: "A01",
    name: config.environment.harnessName,
    provider: knownText(config.manual.provider, MANUAL),
    model: model
      ? `${model} (${config.environment.harnessName} ${config.environment.harnessVersion})`
      : SECTION_A_HINTS.model,
    address: SECTION_A_HINTS.address,
    usage: SECTION_A_HINTS.usage,
    period,
    users: participantNames(config),
    checkedRoles,
    goals: knownText(config.manual.goals, SECTION_A_HINTS.goals),
    records: recordsValue(recordIds),
    settings: knownText(config.manual.settings, SECTION_A_HINTS.settings),
    environment: knownText(config.manual.environment, SECTION_A_HINTS.environment),
    access: knownText(config.manual.access, SECTION_A_HINTS.access),
    serviceChanges: knownText(config.manual.serviceChanges, SECTION_A_HINTS.serviceChanges),
    aiInProject: knownText(config.manual.aiAsFunctionality, SECTION_A_HINTS.aiInProject),
  })
}

function generateToolKarta(
  config: NoitConfig,
  recordIds: string[],
  tool?: ToolInfo,
): string {
  const id = tool?.id ?? "A02"
  return kartaDocument({
    id,
    name: tool?.name ?? MANUAL,
    provider: tool?.provider ?? MANUAL,
    model: SECTION_A_HINTS.model,
    address: SECTION_A_HINTS.address,
    usage: SECTION_A_HINTS.usage,
    period: SECTION_A_HINTS.period,
    users: MANUAL,
    checkedRoles: new Set<string>(),
    goals: tool?.notes ?? SECTION_A_HINTS.goals,
    records: recordsValue(recordIds),
    settings: SECTION_A_HINTS.settings,
    environment: SECTION_A_HINTS.environment,
    access: SECTION_A_HINTS.access,
    serviceChanges: SECTION_A_HINTS.serviceChanges,
    aiInProject: SECTION_A_HINTS.aiInProject,
  })
}

interface EvidenceRow {
  id: string
  path: string
  description: string
}

function generateSectionV(
  config: NoitConfig,
  written: string[],
  base: string,
  recordIds: string[],
): string {
  const relative = new Set(written.map((file) => path.relative(base, file).replaceAll("\\", "/")))
  const rows: EvidenceRow[] = []
  const add = (file: string, description: string): void => {
    if (!relative.has(file)) return
    rows.push({ id: `В${String(rows.length + 1).padStart(2, "0")}`, path: file, description })
  }
  for (const id of recordIds) {
    add(`requests/${id}.txt`, `заявки, уточнения и контекст; ${displayId(id)}`)
    add(`outputs/${id}.txt`, `пълен използван отговор; ${displayId(id)}`)
    add(`inputs/${id}.txt`, `входни материали и версии; ${displayId(id)}`)
  }
  add("changes/working.diff", "собствени промени")
  add("tests/limitations.md", "тестове, резултати и инструкции")
  const kartaFiles = [...relative]
    .filter((file) => /^karta-A[^/]*\.md$/.test(file))
    .sort((a, b) => a.localeCompare(b))
  for (const file of kartaFiles) {
    add(file, `карта ${displayId(file.replace(/^karta-/, "").replace(/\.md$/, ""))}`)
  }
  const recordFiles = [...relative]
    .filter((file) => /^records-B[^/]+\.md$/.test(file))
    .sort((a, b) => a.localeCompare(b))
  for (const file of recordFiles) {
    add(file, `запис ${displayId(file.replace(/^records-/, "").replace(/\.md$/, ""))}`)
  }
  add("declaration.md", "декларация")
  add("checklist.md", "контролен списък")

  const version = textValue(config.manual.projectNumber)
  return [
    `# ${SECTION_V_TITLE}`,
    "",
    `- ${PROJECT_VERSION_LABEL} ${config.project.name}${version ? `; рег. номер ${version}` : ""}`,
    "",
    `## ${SECTION_V_SUBHEADINGS.inventory}`,
    "",
    SECTION_V_INTRO,
    "",
    `| ${SECTION_V_TABLE_HEADER.join(" | ")} |`,
    "| --- | --- | --- |",
    ...rows.map((row) => `| ${row.id} | \`${row.path}\` | ${row.description} |`),
    "",
    SECTION_V_PATHS_NOTE,
    "",
    `## ${SECTION_V_SUBHEADINGS.rules}`,
    "",
    SECTION_V_FILL_RULES,
    "",
    `## ${SECTION_V_SUBHEADINGS.checks}`,
    "",
    ...SECTION_V_CHECKLIST.map((item) => `- ☐ ${item}`),
    "",
  ].join("\n")
}

function generateDeclaration(config: NoitConfig, hasSessions: boolean): string {
  const manual = config.manual
  const participants = Array.isArray(config.participants) ? config.participants : []
  const primary = participants[0]
  const pick = (value: unknown, dots: string): string => textValue(value) ?? dots
  const name = pick(primary?.name ?? manual.name, DOTS.name)
  const egn = pick(primary?.egn ?? manual.egn, DOTS.egn)
  const klass = pick(primary?.class ?? manual.class, DOTS.klass)
  const school = pick(primary?.school ?? manual.school, DOTS.school)
  const city = pick(primary?.city ?? manual.city, DOTS.city)
  const projectNumber = pick(primary?.projectNumber ?? manual.projectNumber, DOTS.project)
  const mark = (checked: boolean): string => (checked ? "☑" : "☐")
  const signRows =
    participants.length > 0
      ? participants.map(
          (participant) => `| ${pick(participant?.name, DOTS.name)} | ${DOTS.sign} | ${DOTS.sign} |`,
        )
      : [`| ${name} | ${DOTS.sign} | ${DOTS.sign} |`]
  return [
    APPENDIX,
    DECLARATION_TITLE,
    "",
    declarationPreamble({ name, egn, klass, school, city, projectNumber }),
    "",
    AREA_HEADING,
    "",
    `| ${AREA_TABLE_HEADER.join(" | ")} |`,
    "| --- | --- | --- |",
    `| ${AREA_ROWS[0]} | ${mark(hasSessions)} | ☐ |`,
    `| ${AREA_ROWS[1]} | ☐ | ☐ |`,
    `| ${AREA_ROWS[2]} | ☐ | ☐ |`,
    "",
    DECLARATIONS_PARAGRAPH,
    "",
    `| ${SIGN_HEADER.join(" | ")} |`,
    "| --- | --- | --- |",
    ...signRows,
    "",
    DECLARATION_FOOTNOTE,
    "",
  ].join("\n")
}

interface ToolCallInfo {
  name: string
  input: Record<string, unknown>
  status?: string
  output?: string
  exitCode?: number
}

interface FileStat {
  path: string
  count: number
  attachment: boolean
}

interface SessionDigest {
  id: string
  title: string
  prompts: string[]
  replies: string[]
  startedAt?: number
  endedAt?: number
  calls: ToolCallInfo[]
  fileStats: Map<string, FileStat>
  toolCounts: Map<string, number>
  agents: string[]
  models: string[]
}

interface RecordPlan {
  spec: RecordSpec
  aggregate: boolean
  digests: SessionDigest[]
}

interface Topic {
  key: string
  label: string
  digests: SessionDigest[]
}

interface LogGroup {
  tool: string
  count: number
  outcome: string
  innerTools: string[]
  sessionIDs: string[]
  order: number
}

const MAX_COMMAND = 150
const MAX_OUTCOME = 140
const MAX_PROMPT = 160
const MAX_REPLY_LINE = 400
const MAX_RESULT_LINES = 48
const SUBSTANTIAL_CALLS = 5
const PROMPT_ESSENCE = 70
const ANSI_RE = /\u001b\[[0-9;]*m/g
const TOOL_FILE_KEYS = ["filePath", "path", "file"]
const TOPIC_RULES = [
  {
    key: "noit",
    label: "noit (backfill/export/check)",
    test: /noit|backfill|\btools\.(?:export|check|status|backfill)|_export\b|_check\b/i,
  },
  { key: "review", label: "преглед за бъгове", test: /bug|error|spelling|review|грешк|бъг/i },
  { key: "greeting", label: "поздрави", test: /\bsay hi\b|\bhello\b|\bhi\b|\bздрав/i },
  { key: "other", label: "други заявки", test: /(?:)/ },
]

function compact(value: string, max: number): string {
  const plain = (value ?? "").replace(ANSI_RE, "").replace(/\s+/g, " ").trim()
  if (plain.length <= max) return plain
  const slice = plain.slice(0, max)
  const cut = slice.lastIndexOf(" ")
  return `${cut > max / 2 ? slice.slice(0, cut) : slice}…`
}

function messageCreated(message: unknown): number | undefined {
  const created = (message as { time?: { created?: unknown } })?.time?.created
  return typeof created === "number" && Number.isFinite(created) ? created : undefined
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const entry of content) {
    const piece = entry as { type?: string; text?: unknown }
    if (piece?.type === "text" && typeof piece.text === "string") texts.push(piece.text)
  }
  return texts.length > 0 ? texts.join("\n") : undefined
}

function resultText(result: unknown): string | undefined {
  if (typeof result === "string") return result
  if (!result || typeof result !== "object") return undefined
  const record = result as Record<string, unknown>
  const texts: string[] = []
  if (Array.isArray(record.content)) {
    for (const entry of record.content) {
      const piece = entry as { type?: string; text?: unknown }
      if (piece?.type === "text" && typeof piece.text === "string") texts.push(piece.text)
    }
  }
  const output = record.output
  if (texts.length === 0 && output && typeof output === "object") {
    const inner = (output as Record<string, unknown>).output
    if (typeof inner === "string") texts.push(inner)
  }
  if (texts.length === 0 && typeof output === "string") texts.push(output)
  return texts.length > 0 ? texts.join("\n") : undefined
}

function pickOutcomeLine(text: string): string {
  const lines = text
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const marker = /pass|fail|error|succeed|warning|not recognized|exited|found \d+/i
  const index = lines.findIndex((line) => marker.test(line))
  if (index >= 0) {
    const chosen = lines[index]
    if (/[.!?…]$/.test(chosen)) return compact(chosen, MAX_OUTCOME)
    return compact(lines.slice(index).join(" "), MAX_OUTCOME)
  }
  return compact(lines[0] ?? "", MAX_OUTCOME)
}

function toProjectPath(value: string, directory: string): string {
  const normalized = value.replaceAll("\\", "/").trim()
  const base = directory.replaceAll("\\", "/").replace(/\/+$/, "")
  const relative = base.length > 0 && normalized.startsWith(`${base}/`)
    ? normalized.slice(base.length + 1)
    : normalized
  return relative.replace(/^\.\//, "")
}

function looksLikeFile(value: string): boolean {
  const name = value.replaceAll("\\", "/").split("/").pop() ?? ""
  return name.includes(".") && /[A-Za-z0-9]/.test(name)
}

function sessionToolCalls(messages: unknown[]): ToolCallInfo[] {
  const out: ToolCallInfo[] = []
  for (const message of messages) {
    const item = message as { type?: string; content?: unknown }
    if (item?.type !== "assistant" || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      const piece = part as {
        type?: string
        name?: string
        tool?: string
        input?: unknown
        state?: { status?: unknown; input?: unknown; content?: unknown; metadata?: unknown }
      }
      if (piece?.type !== "tool") continue
      const state = piece.state ?? {}
      const rawInput = state.input ?? piece.input ?? {}
      const input =
        rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {}
      const metadata =
        state.metadata && typeof state.metadata === "object"
          ? (state.metadata as Record<string, unknown>)
          : {}
      out.push({
        name: piece.name ?? piece.tool ?? "инструмент",
        input,
        status: typeof state.status === "string" ? state.status : undefined,
        output: contentText(state.content),
        exitCode: typeof metadata.exit === "number" ? metadata.exit : undefined,
      })
    }
  }
  return out
}

function digestSession(session: RawSession, directory: string): SessionDigest {
  const times: number[] = []
  const models = new Set<string>()
  const agents = new Set<string>()
  for (const message of session.messages) {
    const created = messageCreated(message)
    if (created !== undefined) times.push(created)
    const model = (message as { model?: { id?: unknown; modelID?: unknown } })?.model
    const modelID = model?.id ?? model?.modelID
    if (typeof modelID === "string" && modelID.length > 0) models.add(modelID)
    const agent = (message as { agent?: unknown })?.agent
    if (typeof agent === "string" && agent.length > 0) agents.add(agent)
  }
  times.sort((a, b) => a - b)

  const calls = sessionToolCalls(session.messages)
  const fileStats = new Map<string, FileStat>()
  const toolCounts = new Map<string, number>()
  for (const call of calls) {
    toolCounts.set(call.name, (toolCounts.get(call.name) ?? 0) + 1)
    for (const key of TOOL_FILE_KEYS) {
      const value = call.input[key]
      if (typeof value !== "string") continue
      const file = toProjectPath(value, directory)
      if (!looksLikeFile(file)) continue
      const dedupe = file.toLowerCase()
      const existing = fileStats.get(dedupe)
      if (existing) existing.count += 1
      else fileStats.set(dedupe, { path: file, count: 1, attachment: false })
      break
    }
  }
  for (const message of session.messages) {
    const item = message as { type?: string; files?: unknown }
    if (item?.type !== "user" || !Array.isArray(item.files)) continue
    for (const entry of item.files) {
      const record = entry as { name?: unknown; filename?: unknown }
      const name =
        typeof record.name === "string"
          ? record.name
          : typeof record.filename === "string"
            ? record.filename
            : undefined
      if (name === undefined) continue
      const file = toProjectPath(name, directory)
      if (!looksLikeFile(file)) continue
      const dedupe = file.toLowerCase()
      const existing = fileStats.get(dedupe)
      if (existing) existing.attachment = true
      else fileStats.set(dedupe, { path: file, count: 0, attachment: true })
    }
  }

  return {
    id: session.id,
    title: session.title,
    prompts: userTexts(session.messages),
    replies: assistantTexts(session.messages),
    startedAt: times[0],
    endedAt: times[times.length - 1],
    calls,
    fileStats,
    toolCounts,
    agents: [...agents],
    models: [...models],
  }
}

function isSubstantial(digest: SessionDigest): boolean {
  if (digest.calls.length >= SUBSTANTIAL_CALLS) return true
  return digest.calls.length >= 2 && digest.replies.join("\n").length >= 200
}

function nextAutoId(used: Set<string>): string {
  let index = 2
  let id = `B${String(index).padStart(2, "0")}`
  while (used.has(id)) {
    index += 1
    id = `B${String(index).padStart(2, "0")}`
  }
  used.add(id)
  return id
}

function planRecords(
  config: NoitConfig,
  sessions: RawSession[],
  digests: Map<string, SessionDigest>,
  manualRecords: RecordEntry[],
  manualIds: string[],
): RecordPlan[] {
  const claimed = new Set<string>()
  for (const spec of config.export.records) {
    for (const id of spec.sessionIDs) claimed.add(id)
  }
  for (const record of manualRecords) {
    if (!Array.isArray(record.sessionIDs)) continue
    for (const id of record.sessionIDs) {
      if (typeof id === "string" && id.length > 0) claimed.add(id)
    }
  }
  const substantial = new Set(
    sessions
      .filter((session) => {
        const digest = digests.get(session.id)
        return digest !== undefined && isSubstantial(digest)
      })
      .map((session) => session.id),
  )
  const plans: RecordPlan[] = []
  for (const spec of config.export.records) {
    const scoped =
      spec.sessionIDs.length > 0
        ? sessions.filter((session) => spec.sessionIDs.includes(session.id))
        : sessions.filter((session) => !substantial.has(session.id))
    plans.push({
      spec,
      aggregate: spec.sessionIDs.length === 0,
      digests: scoped
        .map((session) => digests.get(session.id))
        .filter((digest): digest is SessionDigest => digest !== undefined),
    })
  }
  const used = new Set<string>([...config.export.records.map((record) => record.id), ...manualIds])
  const auto = sessions
    .filter((session) => substantial.has(session.id) && !claimed.has(session.id))
    .sort((a, b) => (digests.get(a.id)?.startedAt ?? 0) - (digests.get(b.id)?.startedAt ?? 0))
  for (const session of auto) {
    const digest = digests.get(session.id)
    if (digest === undefined) continue
    const id = nextAutoId(used)
    plans.push({
      spec: {
        id,
        title: session.title,
        task: digest.prompts.length > 0 ? compact(digest.prompts[0], MAX_PROMPT) : undefined,
        sessionIDs: [session.id],
      },
      aggregate: false,
      digests: [digest],
    })
  }
  return plans
}

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`
}

function periodText(digests: SessionDigest[]): string {
  const starts = digests.map((digest) => digest.startedAt).filter((value): value is number => value !== undefined)
  const ends = digests.map((digest) => digest.endedAt).filter((value): value is number => value !== undefined)
  if (starts.length === 0 || ends.length === 0) return UNKNOWN
  return `${stamp(Math.min(...starts))} → ${stamp(Math.max(...ends))} (UTC)`
}

function toolSummary(digests: SessionDigest[]): { total: number; text: string } {
  const counts = new Map<string, number>()
  for (const digest of digests) {
    for (const [name, count] of digest.toolCounts) counts.set(name, (counts.get(name) ?? 0) + count)
  }
  const total = [...counts.values()].reduce((sum, value) => sum + value, 0)
  const text = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => `${name} ×${count}`)
    .join(", ")
  return { total, text }
}

function nonCommandSummary(digests: SessionDigest[]): string {
  const counts = new Map<string, number>()
  for (const digest of digests) {
    for (const call of digest.calls) {
      if (callCommand(call) !== undefined) continue
      counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => `${name} ×${count}`)
    .join(", ")
}

function callCommand(call: ToolCallInfo): string | undefined {
  const command = call.input.command
  if (typeof command === "string") return compact(command, MAX_COMMAND)
  if (Array.isArray(command)) {
    return compact(command.filter((value) => typeof value === "string").join(" "), MAX_COMMAND)
  }
  const code = call.input.code
  if (typeof code === "string") return compact(code, MAX_COMMAND)
  return undefined
}

function callOutcome(call: ToolCallInfo): string {
  if (call.exitCode !== undefined && call.exitCode !== 0) {
    const detail = call.output ? pickOutcomeLine(call.output) : call.status ?? "грешка"
    return `изходен код ${call.exitCode}: ${detail}`
  }
  if (call.output) {
    const line = pickOutcomeLine(call.output)
    if (line.length > 0) return line
  }
  return call.status ?? "без записан резултат"
}

function groupLog(log: LogEntry[], scopedIDs?: Set<string>): LogGroup[] {
  const map = new Map<
    string,
    {
      tool: string
      pending: number
      settled: number
      outcomes: string[]
      inner: Set<string>
      sessions: Set<string>
      order: number
    }
  >()
  let order = 0
  for (const entry of log) {
    if (entry.type !== "tool") continue
    if (scopedIDs && entry.sessionID && !scopedIDs.has(entry.sessionID)) continue
    const tool = entry.tool ?? "инструмент"
    const key = `${entry.sessionID ?? "-"}|${tool}`
    let group = map.get(key)
    if (group === undefined) {
      group = { tool, pending: 0, settled: 0, outcomes: [], inner: new Set(), sessions: new Set(), order: order++ }
      map.set(key, group)
    }
    if (entry.status === "pending") group.pending += 1
    else group.settled += 1
    if (entry.sessionID) group.sessions.add(entry.sessionID)
    if (tool === "execute") {
      const input = entry.input as { code?: unknown } | null | undefined
      const code = typeof input?.code === "string" ? input.code : ""
      for (const match of code.matchAll(/tools\.([A-Za-z][A-Za-z0-9_]*)\s*\(/g)) {
        group.inner.add(match[1])
      }
    }
    if (entry.status !== "pending") {
      const text = resultText(entry.result) ?? entry.error
      if (typeof text === "string" && text.length > 0) {
        const line = pickOutcomeLine(text)
        if (line.length > 0 && !group.outcomes.includes(line) && group.outcomes.length < 3) {
          group.outcomes.push(line)
        }
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => a.order - b.order)
    .map((group) => ({
      tool: group.tool,
      count: Math.max(group.pending, group.settled, 1),
      outcome: group.outcomes.join("; "),
      innerTools: [...group.inner],
      sessionIDs: [...group.sessions],
      order: group.order,
    }))
}

function mergeGroups(groups: LogGroup[]): LogGroup[] {
  const map = new Map<string, LogGroup>()
  for (const group of groups) {
    const existing = map.get(group.tool)
    if (existing === undefined) {
      map.set(group.tool, { ...group, innerTools: [...group.innerTools], sessionIDs: [...group.sessionIDs] })
      continue
    }
    existing.count += group.count
    for (const tool of group.innerTools) {
      if (!existing.innerTools.includes(tool)) existing.innerTools.push(tool)
    }
    for (const id of group.sessionIDs) {
      if (!existing.sessionIDs.includes(id)) existing.sessionIDs.push(id)
    }
    if (existing.outcome.length === 0) existing.outcome = group.outcome
  }
  return [...map.values()].sort((a, b) => a.order - b.order)
}

function logStep(group: LogGroup): string {
  const name = group.tool === "execute" ? "execute (обвивка)" : `tools.${group.tool}()`
  const inner = group.innerTools.length > 0 ? ` (вътре: ${[...group.innerTools].sort().join(", ")})` : ""
  const outcome =
    group.tool === "execute"
      ? ""
      : group.outcome.length > 0
        ? ` → ${group.outcome}`
        : " → без записан резултат"
  return `${name} ×${group.count}${inner}${outcome}`
}

function classifyTopics(digests: SessionDigest[]): Topic[] {
  const topics: Topic[] = []
  for (const digest of digests) {
    const text = `${digest.prompts.join(" ")} ${digest.title}`
    const rule =
      TOPIC_RULES.find((candidate) => candidate.test.test(text)) ?? TOPIC_RULES[TOPIC_RULES.length - 1]
    let topic = topics.find((candidate) => candidate.key === rule.key)
    if (topic === undefined) {
      topic = { key: rule.key, label: rule.label, digests: [] }
      topics.push(topic)
    }
    topic.digests.push(digest)
  }
  return topics.sort(
    (a, b) =>
      TOPIC_RULES.findIndex((rule) => rule.key === a.key) -
      TOPIC_RULES.findIndex((rule) => rule.key === b.key),
  )
}

function promptEssences(digests: SessionDigest[]): string {
  const counts = new Map<string, number>()
  for (const digest of digests) {
    for (const prompt of digest.prompts) {
      const text = compact(prompt.replace(/^["'«„]+/, "").replace(/["'»“”]+$/, ""), PROMPT_ESSENCE)
      if (text.length === 0) continue
      counts.set(text, (counts.get(text) ?? 0) + 1)
    }
  }
  if (counts.size === 0) return "без заявки"
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const shown = entries
    .slice(0, 2)
    .map(([text, count]) => (count > 1 ? `„${text}“ ×${count}` : `„${text}“`))
  const rest = entries.length - shown.length
  return `${shown.join("; ")}${rest > 0 ? ` …+още ${rest}` : ""}`
}

function replyEssences(digests: SessionDigest[], max: number): string {
  const counts = new Map<string, number>()
  for (const digest of digests) {
    for (const reply of digest.replies) {
      const text = compact(reply.replaceAll("**", "").replaceAll("`", ""), max)
      if (text.length === 0) continue
      counts.set(text, (counts.get(text) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .map(([text, count]) => (count > 1 ? `„${text}“ ×${count}` : `„${text}“`))
    .join("; ")
}

function replyLines(replies: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const reply of replies) {
    const cleaned = reply.replaceAll("**", "").replaceAll("`", "")
    for (const line of cleaned.split(/\r?\n/)) {
      const text = compact(line, MAX_REPLY_LINE)
      if (text.length === 0) continue
      const key = text.slice(0, 100).toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(text)
      if (out.length >= MAX_RESULT_LINES) return out
    }
  }
  return out
}

function artifactsLine(digests: SessionDigest[], prompts: string): string[] {
  const merged = new Map<string, FileStat>()
  for (const digest of digests) {
    for (const [key, stat] of digest.fileStats) {
      const existing = merged.get(key)
      if (existing) {
        existing.count += stat.count
        existing.attachment = existing.attachment || stat.attachment
      } else {
        merged.set(key, { path: stat.path, count: stat.count, attachment: stat.attachment })
      }
    }
  }
  const lowered = prompts.toLowerCase()
  const mentioned = (file: string): boolean => {
    if (lowered.includes(file.toLowerCase())) return true
    const base = file.split("/").pop()?.toLowerCase() ?? ""
    return base.length > 0 && lowered.includes(base)
  }
  const entries = [...merged.values()].filter((stat) => stat.count > 0 || !mentioned(stat.path))
  if (entries.length === 0) return ["- Файлове: няма файлови операции в тези сесии."]
  entries.sort((a, b) => a.path.localeCompare(b.path))
  const parts = entries.map((stat) => {
    const markers: string[] = []
    if (stat.count > 1) markers.push(`×${stat.count}`)
    if (stat.attachment && stat.count === 0) markers.push("прикачен")
    return markers.length > 0 ? `${stat.path} (${markers.join(", ")})` : stat.path
  })
  return [`- Файлове (${entries.length}): ${parts.join(", ")}.`]
}

function topicOutcome(topic: Topic, groups: LogGroup[]): string {
  const ids = new Set(topic.digests.map((digest) => digest.id))
  const outcomes: string[] = []
  for (const group of groups) {
    if (group.tool === "execute") continue
    if (!group.sessionIDs.some((id) => ids.has(id))) continue
    const text = group.outcome.length > 0 ? group.outcome : "без записан резултат"
    if (!outcomes.includes(text) && outcomes.length < 3) outcomes.push(text)
  }
  if (outcomes.length > 0) return outcomes.join("; ")
  const replies = replyEssences(topic.digests, 90)
  if (replies.length > 0) return replies
  return "без отговор и без изпълнение"
}

function globalCoverage(plans: RecordPlan[], sessions: RawSession[], log: LogEntry[]): string {
  const covered = new Set<string>()
  let prompts = 0
  let calls = 0
  for (const plan of plans) {
    for (const digest of plan.digests) {
      covered.add(digest.id)
      prompts += digest.prompts.length
      calls += digest.calls.length
    }
  }
  const uncovered = sessions.filter((session) => !covered.has(session.id)).map((session) => session.id)
  const logCalls = mergeGroups(groupLog(log)).reduce((sum, group) => sum + group.count, 0)
  const status = uncovered.length === 0 ? "пълно покритие" : `непокрити: ${uncovered.join(", ")}`
  return `Общо в дневници B: ${covered.size} сесии / ${prompts} заявки / ${calls} извиквания на инструменти (сесии) + ${logCalls} извиквания от ai-log — ${status}.`
}

const MAX_STEPS = 12

function evidenceRef(dir: string, id: string): string {
  return `[${dir}/${id}.txt](${dir}/${id}.txt)`
}

function filesText(digests: SessionDigest[]): string {
  return artifactsLine(digests, digests.flatMap((digest) => digest.prompts).join(" "))
    .join(" ")
    .replace(/^-\s*/, "")
}

function verificationText(config: NoitConfig, groups: LogGroup[]): string {
  const base = knownText(config.manual.verification, MANUAL)
  const tests = groups.filter((group) => /test|pytest|jest|vitest/i.test(group.tool))
  if (tests.length === 0) return base
  return `${base} Тестове: ${tests.map((group) => logStep(group)).join("; ")}.`
}

function commandSteps(
  digests: SessionDigest[],
  groups: LogGroup[],
  includeSessions: boolean,
): { action: string; expected: string }[] {
  const steps: { action: string; expected: string }[] = []
  if (includeSessions) {
    for (const digest of digests) {
      const who = [
        digest.agents[0] ? `агент ${digest.agents[0]}` : "",
        digest.models[0] ? `модел ${digest.models[0]}` : "",
      ]
        .filter((value) => value.length > 0)
        .join(", ")
      steps.push({
        action: `Сесия ${digest.id}${who.length > 0 ? ` (${who})` : ""}`,
        expected: `Заявки: ${digest.prompts.length}; извиквания на инструменти: ${digest.calls.length}`,
      })
    }
  }
  for (const group of groups) {
    steps.push({
      action: logStep(group),
      expected: group.outcome.length > 0 ? group.outcome : "без записан резултат",
    })
  }
  const commandCounts = new Map<string, string>()
  for (const digest of digests) {
    for (const call of digest.calls) {
      const command = callCommand(call)
      if (command === undefined) continue
      if (groups.length > 0 && call.name === "execute") continue
      commandCounts.set(`\`${command}\``, callOutcome(call))
    }
  }
  for (const [action, expected] of commandCounts) steps.push({ action, expected })
  if (steps.length === 0) {
    steps.push({
      action: "Няма изпълнени команди",
      expected: `${NOT_APPLICABLE}: няма какво да се повтори`,
    })
  }
  return steps.slice(0, MAX_STEPS)
}

interface RecordSections {
  task: string
  requests: string
  context: string
  result: string
  usage: string
  ownWork: string
  verification: string
  steps: { action: string; expected: string }[]
  limitations: string
}

function renderRecord(
  config: NoitConfig,
  id: string,
  period: string,
  sections: RecordSections,
): string {
  return [
    `# ${SECTION_B_TITLE} (${displayId(id)})`,
    "",
    SECTION_B_INTRO,
    "",
    `- ${RECORD_NUMBER_LABEL} [${displayId(id)}; А01]`,
    `- ${RECORD_PERIOD_LABEL} ${period}; ${participantNames(config)}`,
    "",
    `## ${SECTION_B_GROUPS[0]}`,
    "",
    `- ${SECTION_B_FIELDS[0]}: ${sections.task}`,
    `- ${SECTION_B_FIELDS[1]}: ${sections.requests}`,
    `- ${SECTION_B_FIELDS[2]}: ${sections.context}`,
    "",
    `## ${SECTION_B_GROUPS[1]}`,
    "",
    `- ${SECTION_B_FIELDS[3]}: ${sections.result}`,
    `- ${SECTION_B_FIELDS[4]}: ${sections.usage}`,
    `- ${SECTION_B_FIELDS[5]}: ${sections.ownWork}`,
    `- ${SECTION_B_FIELDS[6]}: ${sections.verification}`,
    "",
    `## ${SECTION_B_GROUPS[2]}`,
    "",
    SECTION_B_STEPS_INTRO,
    "",
    `| ${SECTION_B_STEPS_HEADER.join(" | ")} |`,
    "| --- | --- | --- |",
    ...sections.steps.map(
      (step, index) => `| ${index + 1} | ${escapeCell(step.action)} | ${escapeCell(step.expected)} |`,
    ),
    "",
    `${SECTION_B_FIELDS[7]}: ${sections.limitations}`,
    "",
    SECTION_B_REPRO_NOTE,
    "",
  ].join("\n")
}

function buildAggregateRecord(
  plan: RecordPlan,
  _plans: RecordPlan[],
  _sessions: RawSession[],
  log: LogEntry[],
  config: NoitConfig,
): string {
  const digests = plan.digests
  const id = plan.spec.id
  const scopedIDs = new Set(digests.map((digest) => digest.id))
  const rawGroups = groupLog(log, scopedIDs)
  const groups = mergeGroups(rawGroups)
  const topics = classifyTopics(digests)
  const { total: callTotal } = toolSummary(digests)
  const promptTotal = digests.reduce((sum, digest) => sum + digest.prompts.length, 0)
  const files = filesText(digests)
  const task =
    textValue(plan.spec.task) ??
    `Общ запис за рутинна помощ: ${digests.length} сесии, ${topics.length} теми.`
  const topicPrompts =
    topics.length === 0
      ? `${NOT_APPLICABLE}: няма сесии в обхвата.`
      : topics
          .map((topic) => `„${topic.label}“: ${promptEssences(topic.digests)}`)
          .join("; ")
  const topicResults =
    topics.length === 0
      ? `${NOT_APPLICABLE}: няма сесии в обхвата.`
      : topics
          .map((topic) => `„${topic.label}“: ${topicOutcome(topic, rawGroups)}`)
          .join("; ")
  const topicSteps = topics.map((topic) => ({
    action: `Тема „${topic.label}“ (${topic.digests.length} сесии)`,
    expected: topicOutcome(topic, rawGroups),
  }))
  const steps = [...topicSteps, ...commandSteps(digests, groups, false)].slice(0, MAX_STEPS)
  return renderRecord(config, id, periodText(digests), {
    task,
    requests: `Виж ${evidenceRef("requests", id)}. ${topicPrompts}.`,
    context: `Виж ${evidenceRef("inputs", id)}; сесии ${digests.map((digest) => digest.id).join(", ")}; заявки: ${promptTotal}; извиквания на инструменти: ${callTotal}; ${files}`,
    result: `Виж ${evidenceRef("outputs", id)}. ${topicResults}.`,
    usage: files,
    ownWork: knownText(config.manual.ownWork, MANUAL),
    verification: verificationText(config, groups),
    steps,
    limitations: knownText(config.manual.limitations, MANUAL),
  })
}

function buildTaskRecord(
  plan: RecordPlan,
  _plans: RecordPlan[],
  _sessions: RawSession[],
  log: LogEntry[],
  config: NoitConfig,
): string {
  const digests = plan.digests
  const id = plan.spec.id
  const scopedIDs = new Set(digests.map((digest) => digest.id))
  const groups = mergeGroups(groupLog(log, scopedIDs))
  const { total: callTotal } = toolSummary(digests)
  const promptTotal = digests.reduce((sum, digest) => sum + digest.prompts.length, 0)
  const files = filesText(digests)
  const task =
    textValue(plan.spec.task) ??
    (digests[0]?.prompts[0] ? compact(digests[0].prompts[0], MAX_PROMPT) : MANUAL)
  const prompts = `${promptTotal} заявки; ${promptEssences(digests)}`
  const results = replyEssences(digests, 240)
  return renderRecord(config, id, periodText(digests), {
    task,
    requests: `Виж ${evidenceRef("requests", id)}; ${prompts}.`,
    context: `Виж ${evidenceRef("inputs", id)}; сесии ${digests.map((digest) => digest.id).join(", ")}; извиквания на инструменти: ${callTotal}; ${files}`,
    result: `Виж ${evidenceRef("outputs", id)}. ${results.length > 0 ? results : `${NOT_APPLICABLE}: няма текстов отговор.`}`,
    usage: files,
    ownWork: knownText(config.manual.ownWork, MANUAL),
    verification: verificationText(config, groups),
    steps: commandSteps(digests, groups, true),
    limitations: knownText(config.manual.limitations, MANUAL),
  })
}

function buildRecord(
  plan: RecordPlan,
  plans: RecordPlan[],
  sessions: RawSession[],
  log: LogEntry[],
  config: NoitConfig,
): string {
  return plan.aggregate
    ? buildAggregateRecord(plan, plans, sessions, log, config)
    : buildTaskRecord(plan, plans, sessions, log, config)
}

function oneLine(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback
  const text = value.replace(/\s+/g, " ").trim()
  return text.length > 0 ? text : fallback
}

function buildManualRecord(manual: ManualRecordPlan, config: NoitConfig): string {
  const record = manual.record
  const id = manual.id
  const title = oneLine(record.title, `Ръчен запис ${displayId(id)}`)
  const task = oneLine(record.task, "")
  const taskText =
    task.length > 0 && !isUnknown(task)
      ? task
      : `Ръчен запис „${title}“ без допълнително описание на задачата.`
  const sessions = Array.isArray(record.sessionIDs)
    ? record.sessionIDs.filter((value): value is string => typeof value === "string" && value.length > 0)
    : []
  const period = `${oneLine(record.startedAt, UNKNOWN)} → ${oneLine(record.endedAt, UNKNOWN)}`
  const steps: { action: string; expected: string }[] = [
    {
      action: `Ръчен запис ${displayId(id)} „${compact(title, MAX_PROMPT)}“`,
      expected: "въведен от участника",
    },
  ]
  if (task.length > 0) steps.push({ action: `Задача: ${compact(task, MAX_REPLY_LINE)}`, expected: "описанието на задачата" })
  if (sessions.length === 0) {
    steps.push({
      action: `Изпълнете описаните от участника действия в съответния ИИ инструмент извън ${config.environment.harnessName}`,
      expected: "резултатите се отчитат ръчно",
    })
  } else {
    for (const sessionID of sessions) {
      steps.push({ action: `Сесия ${sessionID} — виж ${evidenceRef("inputs", id)}`, expected: "каптираните входни данни" })
    }
  }
  return renderRecord(config, id, period, {
    task: taskText,
    requests:
      sessions.length > 0
        ? `Виж ${evidenceRef("requests", id)}; „${title}“.`
        : `Ръчен запис „${title}“; ${NOT_APPLICABLE}: няма каптирувани заявки.`,
    context:
      sessions.length > 0
        ? `Виж ${evidenceRef("inputs", id)}; сесии ${sessions.join(", ")}.`
        : `Ръчен запис, въведен извън каптирането на ${config.environment.harnessName}; ${NOT_APPLICABLE}: няма входни файлове.`,
    result:
      sessions.length > 0
        ? `Виж ${evidenceRef("outputs", id)}; ${record.status === "closed" ? `записът е приключен на ${oneLine(record.endedAt, UNKNOWN)}` : "записът е отворен"}.`
        : record.status === "closed"
          ? `Ръчен запис ${displayId(id)}: приключен на ${oneLine(record.endedAt, UNKNOWN)}; резултатите са отчетени от участника.`
          : `Ръчен запис ${displayId(id)}: отворен; резултатите се отчитат от участника при завършване.`,
    usage: title,
    ownWork: knownText(config.manual.ownWork, MANUAL),
    verification: knownText(config.manual.verification, MANUAL),
    steps: steps.slice(0, MAX_STEPS),
    limitations: knownText(config.manual.limitations, MANUAL),
  })
}

async function sha256(file: string): Promise<string> {
  const data = await fs.readFile(file)
  return crypto.createHash("sha256").update(data).digest("hex")
}

const PII_PLACEHOLDER = "[ЛИЧНИ ДАННИ]"

const PII_MANUAL_KEYS = [
  "name",
  "egn",
  "class",
  "school",
  "city",
  "projectNumber",
  "author",
  "participants",
] as const

function piiValues(config: NoitConfig): string[] {
  const values = new Set<string>()
  const push = (value: unknown): void => {
    if (typeof value !== "string") return
    const trimmed = value.trim()
    if (trimmed.length === 0 || isUnknown(trimmed)) return
    values.add(trimmed)
  }
  const manual = config.manual as unknown as Record<string, unknown>
  for (const key of PII_MANUAL_KEYS) push(manual[key])
  for (const participant of config.participants ?? []) {
    push(participant?.name)
    push(participant?.egn)
    push(participant?.class)
    push(participant?.school)
    push(participant?.city)
    push(participant?.projectNumber)
  }
  return [...values].sort((a, b) => b.length - a.length || a.localeCompare(b))
}

function replaceExactValue(text: string, value: string): string {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  try {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu")
    return text.replace(pattern, PII_PLACEHOLDER)
  } catch {
    return text.split(value).join(PII_PLACEHOLDER)
  }
}

const EGN_BACKSTOP = /(?<!\d)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\s?\d{4}(?!\d)/g

function stripPersonalData(text: string, config: NoitConfig): string {
  let output = text
  for (const value of piiValues(config)) output = replaceExactValue(output, value)
  return output.replace(EGN_BACKSTOP, PII_PLACEHOLDER)
}

function publicExportEnabled(ctx: PluginContext, config: NoitConfig): boolean {
  const fromConfig = (config.export as { public?: unknown }).public
  if (typeof fromConfig === "boolean") return fromConfig
  const options = (ctx as unknown as { options?: { export?: { public?: unknown } } }).options
  return options?.export?.public === true
}

async function mirrorPublicCopy(
  config: NoitConfig,
  exportBase: string,
  publicBase: string,
): Promise<number> {
  let count = 0
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const source = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(source)
        continue
      }
      if (!entry.isFile()) continue
      const relative = path.relative(exportBase, source)
      const target = path.join(publicBase, relative)
      const text = stripPersonalData(await fs.readFile(source, "utf8"), config)
      const safe = redact(text).text
      await ensureDir(path.dirname(target))
      await fs.writeFile(target, safe, "utf8")
      count += 1
    }
  }
  await walk(exportBase)
  return count
}

export async function runExport(
  ctx: PluginContext,
  config: NoitConfig,
  _options: { force?: boolean } = {},
): Promise<ExportSummary> {
  const base = exportDir(ctx)
  const requestsDir = path.join(base, "requests")
  const outputsDir = path.join(base, "outputs")
  const inputsDir = path.join(base, "inputs")
  const changesDir = path.join(base, "changes")
  const testsDir = path.join(base, "tests")
  await ensureDir(base)
  // Re-runs must not leave evidence from a previous record set behind: the
  // manifest and Раздел В describe only the current run.
  for (const dir of [requestsDir, outputsDir, inputsDir, changesDir, testsDir]) {
    await fs.rm(dir, { recursive: true, force: true })
    await ensureDir(dir)
  }
  const generatedTopLevel = [/^karta-A.*\.md$/i, /^records-B.*\.md$/i, /^declaration\.md$/i, /^section-V\.md$/i]
  for (const entry of await fs.readdir(base, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!generatedTopLevel.some((pattern) => pattern.test(entry.name))) continue
    await fs.rm(path.join(base, entry.name), { force: true })
  }

  const written: string[] = []
  const collector = makeCollector()

  const sessions = await readRawSessions(ctx)
  const log = await readLog(ctx)

  const digests = new Map<string, SessionDigest>()
  for (const session of sessions) {
    digests.set(session.id, digestSession(session, config.project.directory))
  }
  const manualRecords = await readRecords(ctx)
  const usedIds = new Set<string>()
  for (const spec of config.export.records) {
    if (typeof spec.id === "string" && spec.id.length > 0) usedIds.add(spec.id)
  }
  const manualPlans = planManualRecords(manualRecords, usedIds)
  const plans = planRecords(
    config,
    sessions,
    digests,
    manualRecords,
    manualPlans.map((plan) => plan.id),
  )
  const recordIds = [...plans.map((plan) => plan.spec.id), ...manualPlans.map((plan) => plan.id)]
  const sessionById = new Map(sessions.map((session) => [session.id, session]))
  const targets: EvidenceTarget[] = []
  for (const plan of plans) {
    targets.push({
      id: plan.spec.id,
      sessions: plan.digests
        .map((digest) => sessionById.get(digest.id))
        .filter((session): session is RawSession => session !== undefined),
    })
  }
  for (const manual of manualPlans) {
    const ids = Array.isArray(manual.record.sessionIDs) ? manual.record.sessionIDs : []
    targets.push({ id: manual.id, sessions: sessions.filter((session) => ids.includes(session.id)) })
  }

  await writeEvidencePackages(base, targets, log, collector, written, config)
  await generateChanges(ctx, collector, written, changesDir, config)
  await generateTests(log, collector, written, testsDir, config)

  if (config.export.includeKarta) {
    await writeRedacted(
      collector,
      path.join(base, "karta-A01.md"),
      generateKarta(config, sessions.length > 0, sessions, recordIds),
      written,
    )
    const tools = (Array.isArray(config.export.tools) ? config.export.tools : []).filter(
      (tool): tool is ToolInfo =>
        Boolean(tool) &&
        typeof tool === "object" &&
        typeof tool.id === "string" &&
        /^A\d{2,}$/.test(tool.id) &&
        tool.id !== "A01" &&
        typeof tool.name === "string" &&
        tool.name.trim().length > 0,
    )
    if (tools.length > 0) {
      for (const tool of tools) {
        await writeRedacted(
          collector,
          path.join(base, `karta-${tool.id}.md`),
          generateToolKarta(config, recordIds, tool),
          written,
        )
      }
    } else {
      await writeRedacted(
        collector,
        path.join(base, "karta-A02.md"),
        generateToolKarta(config, recordIds),
        written,
      )
    }
  }

  for (const plan of plans) {
    await writeRedacted(
      collector,
      path.join(base, `records-${plan.spec.id}.md`),
      buildRecord(plan, plans, sessions, log, config),
      written,
    )
  }
  for (const manual of manualPlans) {
    await writeRedacted(
      collector,
      path.join(base, `records-${manual.id}.md`),
      buildManualRecord(manual, config),
      written,
    )
  }

  if (config.export.includeDeclaration) {
    await writeRedacted(
      collector,
      path.join(base, "declaration.md"),
      generateDeclaration(config, sessions.length > 0),
      written,
    )
  }

  await writeRedacted(
    collector,
    path.join(base, "section-V.md"),
    generateSectionV(config, written, base, recordIds),
    written,
  )

  const findings = collector.list()
  const redactionReport = {
    generatedAt: new Date().toISOString(),
    project: config.project.name,
    total: collector.total(),
    findings,
    note: "Суровите .noit/ai-log.jsonl и .noit/raw/ не се редактират и са в .gitignore.",
  }
  await fs.writeFile(
    path.join(base, "redaction-report.json"),
    JSON.stringify(redactionReport, null, 2),
    "utf8",
  )
  written.push(path.join(base, "redaction-report.json"))

  const checklistFile = path.join(base, "checklist.md")
  if (!(await pathExists(checklistFile))) {
    await fs.writeFile(
      checklistFile,
      "# Контролен списък\n\n- Този файл се презаписва от проверката при експорт.\n",
      "utf8",
    )
  }

  const manifestFile = path.join(base, "manifest.json")
  const listExportFiles = async (dir: string): Promise<string[]> => {
    const files: string[] = []
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) files.push(...(await listExportFiles(full)))
      else if (entry.isFile()) files.push(full)
    }
    return files
  }
  const buildManifest = async (): Promise<{ path: string; bytes: number; sha256: string }[]> => {
    const files: { path: string; bytes: number; sha256: string }[] = []
    for (const file of await listExportFiles(base)) {
      const relative = path.relative(base, file).replaceAll("\\", "/")
      if (relative === "manifest.json") continue
      const stat = await fs.stat(file)
      files.push({ path: relative, bytes: stat.size, sha256: await sha256(file) })
    }
    return files.sort((a, b) => a.path.localeCompare(b.path))
  }
  const writeManifest = async () => {
    const data = {
      generatedAt: new Date().toISOString(),
      project: config.project.name,
      directory: config.project.directory,
      plugin: `${config.environment.plugin}@${config.environment.pluginVersion}`,
      opencodeVersion: config.environment.harnessVersion,
      sessions: sessions.map((session) => session.id),
      redactions: collector.total(),
      files: await buildManifest(),
    }
    await fs.writeFile(manifestFile, JSON.stringify(data, null, 2), "utf8")
    return data
  }

  await writeManifest()

  const { runCheck } = await import("./check.ts")
  await runCheck(ctx, config, { strict: false })
  const manifest = await writeManifest()

  let publicNote = ""
  if (publicExportEnabled(ctx, config)) {
    const publicBase = path.join(noitRoot(ctx), "public")
    const copied = await mirrorPublicCopy(config, base, publicBase)
    publicNote = `; публично копие без лични данни: ${copied} файла в ${publicBase}`
  }

  return {
    generatedAt: manifest.generatedAt,
    sessions: sessions.length,
    files: [...manifest.files.map((f) => f.path), "manifest.json"],
    redactions: collector.total(),
    message:
      `Експорт: ${sessions.length} сесии, ${manifest.files.length + 1} файла, ` +
      `${collector.total()} редакции в ${base}${publicNote}.`,
  }
}

