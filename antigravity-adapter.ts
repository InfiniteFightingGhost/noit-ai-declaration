import { existsSync } from "node:fs"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { HarnessAdapter, SessionMeta, SessionPayload } from "./adapter.ts"
import { normalizeDirectory } from "./db.ts"

/** One record from an Antigravity transcript. Only the fields the adapter reads. */
export interface AntigravityRecord {
  step_index?: number
  source?: string
  type?: string
  status?: string
  created_at?: string
  content?: string
  thinking?: string
  tool_calls?: unknown[]
  error?: string
}

/** Counters that make skipped records visible without changing the core shape. */
export interface AntigravityDebug {
  records: number
  emitted: number
  skippedCheckpoint: number
  skippedToolResult: number
  skippedSystem: number
  skippedError: number
  skippedEmptyUser: number
  skippedEmptyAssistant: number
  skippedGeneric: number
  skippedSearchWeb: number
  skippedUnknown: number
  deduplicated: number
  malformed: number
  truncated: number
}

export interface AntigravityTranscript {
  messages: unknown[]
  debug: AntigravityDebug
}

export interface AntigravityAdapterOptions {
  /** Override the base root. Defaults to NOIT_ANTIGRAVITY_ROOT or ~/.gemini/antigravity. */
  root?: string | string[]
  /** When true, sessions with no attribution are assigned to the requested directory. */
  includeUnattributed?: boolean
  /**
   * Directories whose sessions are never attributed. A transcript that mentions
   * one of these paths, or its basename as a path component, is left unattributed.
   */
  excludeDirectories?: string[]
}

export interface AntigravityAdapter extends HarnessAdapter {
  readonly debug: AntigravityDebug
}

const TOOL_TYPES = new Set([
  "LIST_DIRECTORY",
  "VIEW_FILE",
  "GREP_SEARCH",
  "CODE_ACTION",
  "RUN_COMMAND",
])

function emptyDebug(): AntigravityDebug {
  return {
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
  }
}

function findMatchingBrace(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") {
      depth += 1
      continue
    }
    if (ch === "}") {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

function looksLikeRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.type !== "string") return false
  return typeof record.source === "string" || typeof record.step_index === "number"
}

/** A raw candidate that starts like a transcript record rather than a brace fragment. */
function looksLikeRecordStart(text: string): boolean {
  return /^\s*\{\s*"(?:step_index|source|type)"/.test(text)
}

/**
 * Find the next plausible record start. This is a raw search on purpose: after
 * corruption the opening brace can be swallowed by an unterminated string, so a
 * string-aware walker would miss the record that follows.
 */
function findNextRecordStart(text: string, from: number): number {
  const pattern = /\{\s*"(?:step_index|source|type)"/g
  pattern.lastIndex = from
  const match = pattern.exec(text)
  return match ? match.index : -1
}

/** True when `index` sits inside a string literal opened at or after `from`. */
function isInsideString(text: string, from: number, index: number): boolean {
  let inString = false
  let escaped = false
  for (let i = from; i < index; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
  }
  return inString
}

/** The next non-whitespace character after `from`, or "" at end of text. */
function nextCharAfter(text: string, from: number): string {
  let i = from
  while (i < text.length && /\s/.test(text[i])) i += 1
  return i < text.length ? text[i] : ""
}

/**
 * Find the next record start that is not a JSON snippet or a nested object.
 * A raw match inside an unterminated string is ambiguous: it is either a real
 * record concatenated after a truncated string, or a JSON example inside the
 * string. A match that is followed by a closing quote is a snippet. A match
 * that is followed by JSON punctuation (`,`/`}`/`]`) is a nested object. Both
 * are skipped; anything else is a real record after a truncated outer.
 */
function findNextRecordStartSafe(text: string, outerStart: number, from: number): number {
  let search = from
  while (search < text.length) {
    const next = findNextRecordStart(text, search)
    if (next === -1) return -1
    const innerEnd = findMatchingBrace(text, next)
    if (innerEnd === -1) {
      search = next + 1
      continue
    }
    const after = nextCharAfter(text, innerEnd)
    if (isInsideString(text, outerStart, next)) {
      if (after !== '"') return next
    } else if (after !== "," && after !== "}" && after !== "]" && after !== '"') {
      return next
    }
    search = next + 1
  }
  return -1
}

/** Find the next `{` that is outside a string literal. */
function findNextObjectStart(text: string, from: number): number {
  let inString = false
  let escaped = false
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") return i
  }
  return -1
}

/**
 * Remove commas that sit immediately before a closing brace or bracket, while
 * leaving commas inside string literals untouched. This is the common
 * "trailing comma" corruption that JSON.parse rejects but which is otherwise
 * unambiguous.
 */
function stripTrailingCommas(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j += 1
      if (text[j] === "}" || text[j] === "]") continue
    }
    out += ch
  }
  return out
}

/**
 * Repair a truncated JSON object by closing the dangling string and any open
 * brackets. Returns undefined when the fragment cannot be repaired.
 */
function repairJson(prefix: string): unknown | undefined {
  let text = prefix.trimEnd()
  if (!text) return undefined
  let inString = false
  let escaped = false
  const stack: string[] = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") stack.push("}")
    else if (ch === "[") stack.push("]")
    else if (ch === "}" || ch === "]") stack.pop()
  }
  if (inString) text += escaped ? '\\"' : '"'
  text = stripTrailingCommas(text)
  text = text.replace(/,\s*$/, "")
  for (let i = stack.length - 1; i >= 0; i -= 1) text += stack[i]
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
  } catch {
    // Not repairable.
  }
  return undefined
}

/**
 * Salvage the leading record from a malformed candidate. Some runtimes expose a
 * parser position in the error text; when they do, the valid prefix ends there,
 * so we can close it and keep the metadata even when the record was cut
 * mid-string. The position is only a hint: repairJson also handles the common
 * trailing-comma corruption without it.
 */
function salvageRecord(candidate: string): unknown | undefined {
  try {
    const parsed = JSON.parse(candidate)
    if (looksLikeRecord(parsed)) return parsed
  } catch {
    // Fall through to prefix repair.
  }
  let position = -1
  try {
    JSON.parse(candidate)
  } catch (error) {
    const match = /position (\d+)/.exec(error instanceof Error ? error.message : String(error))
    if (match) {
      const value = Number(match[1])
      if (Number.isFinite(value) && value >= 0 && value <= candidate.length) position = value
    }
  }
  const prefixes = position >= 0 ? [candidate.slice(0, position), candidate] : [candidate]
  for (const prefix of prefixes) {
    const repaired = repairJson(prefix)
    if (!repaired) continue
    if (looksLikeRecord(repaired)) return repaired
    const record = repaired as Record<string, unknown>
    if (typeof record.step_index === "number" && typeof record.source === "string") {
      return { ...record, type: typeof record.type === "string" ? record.type : "UNKNOWN" }
    }
  }
  return undefined
}

/**
 * A truncated record can be concatenated with the next record without a
 * newline. The outer brace walker sees the next record as nested and fails to
 * parse the whole candidate. Recover each record-shaped object inside it using
 * a string-aware walker so braces inside strings are ignored.
 */
function recoverRecords(candidate: string): unknown[] {
  const recovered: unknown[] = []
  let i = 1
  while (i < candidate.length) {
    const next = findNextObjectStart(candidate, i)
    if (next === -1) break
    const end = findMatchingBrace(candidate, next)
    if (end === -1) break
    const sub = candidate.slice(next, end)
    try {
      const parsed = JSON.parse(sub)
      if (looksLikeRecord(parsed)) recovered.push(parsed)
    } catch {
      // Keep scanning for the next object.
    }
    i = end
  }
  return recovered
}

/**
 * Extract top-level JSON objects from a transcript. Transcript lines are not
 * reliably one-record-per-line: embedded newlines and orphan fragments exist,
 * so we walk characters and match braces while respecting string literals and
 * escapes. CHECKPOINT duplication is handled later by mapRecords.
 */
export function scanJsonObjectsWithStats(text: string): {
  objects: unknown[]
  malformed: number
  truncated: number
} {
  const objects: unknown[] = []
  let malformed = 0
  let truncated = 0
  let i = 0
  const len = text.length
  while (i < len) {
    while (i < len && text[i] !== "{") i++
    if (i >= len) break
    const start = i
    const end = findMatchingBrace(text, start)
    if (end === -1) {
      const next = findNextRecordStartSafe(text, start, start + 1)
      const fragment = next === -1 ? text.slice(start) : text.slice(start, next)
      if (looksLikeRecordStart(fragment)) {
        malformed += 1
        truncated += 1
        const salvaged = salvageRecord(fragment)
        if (salvaged) objects.push(salvaged)
      }
      if (next === -1) break
      i = next
      continue
    }
    const candidate = text.slice(start, end)
    let parsed: unknown
    try {
      parsed = JSON.parse(candidate)
    } catch {
      parsed = undefined
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (looksLikeRecord(parsed)) objects.push(parsed)
      i = end
      continue
    }
    const recordShaped = looksLikeRecordStart(candidate)
    if (recordShaped) {
      malformed += 1
      const salvaged = salvageRecord(candidate)
      if (salvaged) objects.push(salvaged)
      // A balanced record-shaped candidate is the record itself. Nested objects
      // are data, not separate transcript records. The one exception is a real
      // next record concatenated after a truncated string, which looks nested
      // only because its closing brace balances the outer opening brace.
      const next = findNextRecordStartSafe(text, start, start + 1)
      if (next !== -1 && next < end) {
        i = next
        continue
      }
      i = end
      continue
    }
    const next = findNextRecordStartSafe(text, start, start + 1)
    if (next !== -1 && next < end) {
      i = next
      continue
    }
    for (const record of recoverRecords(candidate)) objects.push(record)
    i = end
  }
  return { objects, malformed, truncated }
}

export function scanJsonObjects(text: string): unknown[] {
  return scanJsonObjectsWithStats(text).objects
}

/**
 * Normalize tool_calls[].args. transcript_full stores args as an object;
 * transcript.jsonl may store a JSON string. Parse strings and keep raw text on
 * failure so callers still see something useful.
 */
export function normalizeToolCalls(
  toolCalls: unknown,
): { name: string; args: unknown }[] {
  if (!Array.isArray(toolCalls)) return []
  const out: { name: string; args: unknown }[] = []
  for (const call of toolCalls) {
    if (!call || typeof call !== "object") continue
    const record = call as { name?: unknown; args?: unknown }
    const name = typeof record.name === "string" ? record.name : "tool"
    let args = record.args
    if (typeof args === "string") {
      try {
        args = JSON.parse(args)
      } catch {
        // Keep the raw string so malformed args are still visible.
      }
    }
    out.push({ name, args })
  }
  return out
}

function compareRecords(a: AntigravityRecord, b: AntigravityRecord): number {
  const ta = typeof a.created_at === "string" ? Date.parse(a.created_at) : Number.NaN
  const tb = typeof b.created_at === "string" ? Date.parse(b.created_at) : Number.NaN
  const aValid = Number.isFinite(ta)
  const bValid = Number.isFinite(tb)
  if (aValid && bValid && ta !== tb) return ta - tb
  if (aValid && !bValid) return -1
  if (!aValid && bValid) return 1
  const sa = typeof a.step_index === "number" ? a.step_index : Number.POSITIVE_INFINITY
  const sb = typeof b.step_index === "number" ? b.step_index : Number.POSITIVE_INFINITY
  if (sa === sb) return 0
  return sa - sb
}

/**
 * Map Antigravity records to the harness-agnostic message shape. `type` is the
 * discriminator because MODEL appears on both PLANNER_RESPONSE and tool-result
 * records. `thinking` has no home in the target shape and is dropped for MVP.
 * Records that repeat the same step_index, type and content are emitted once;
 * the repeat is counted in debug.deduplicated.
 */
export function mapRecords(
  records: AntigravityRecord[],
  stats: { malformed?: number; truncated?: number } = {},
): AntigravityTranscript {
  const debug = emptyDebug()
  debug.malformed = stats.malformed ?? 0
  debug.truncated = stats.truncated ?? 0
  const messages: unknown[] = []
  const seen = new Set<string>()
  const ordered = records
    .filter(
      (record): record is AntigravityRecord =>
        Boolean(record) && typeof record === "object" && !Array.isArray(record),
    )
    .sort(compareRecords)
  for (const record of ordered) {
    debug.records += 1
    const key = JSON.stringify([record.step_index, record.type, record.content])
    if (seen.has(key)) {
      debug.deduplicated += 1
      continue
    }
    seen.add(key)
    const type = record.type
    if (record.source === "USER_EXPLICIT" && type === "USER_INPUT") {
      const content = typeof record.content === "string" ? record.content : ""
      if (!content.trim()) {
        debug.skippedEmptyUser += 1
        continue
      }
      messages.push({ type: "user", text: content })
      debug.emitted += 1
      continue
    }
    if (record.source === "MODEL" && type === "PLANNER_RESPONSE") {
      const parts: unknown[] = []
      const content = typeof record.content === "string" ? record.content : ""
      if (content.trim()) parts.push({ type: "text", text: content })
      for (const call of normalizeToolCalls(record.tool_calls)) {
        parts.push({ type: "tool", name: call.name, state: { input: call.args } })
      }
      if (parts.length === 0) {
        debug.skippedEmptyAssistant += 1
        continue
      }
      messages.push({ type: "assistant", content: parts })
      debug.emitted += 1
      continue
    }
    if (type === "CHECKPOINT" || type === "CONVERSATION_HISTORY") {
      debug.skippedCheckpoint += 1
      continue
    }
    if (type === "SYSTEM_MESSAGE" || type === "EPHEMERAL_MESSAGE") {
      debug.skippedSystem += 1
      continue
    }
    if (type === "ERROR_MESSAGE") {
      debug.skippedError += 1
      continue
    }
    if (type === "GENERIC") {
      debug.skippedGeneric += 1
      continue
    }
    if (type === "SEARCH_WEB") {
      debug.skippedSearchWeb += 1
      continue
    }
    if (record.source === "MODEL" && type && TOOL_TYPES.has(type)) {
      debug.skippedToolResult += 1
      continue
    }
    debug.skippedUnknown += 1
  }
  return { messages, debug }
}

/**
 * Attribution text is asymmetric on purpose. Positive attribution (does this
 * session belong to the requested directory?) uses only user/assistant prose
 * and tool arguments, so a checkpoint cannot pull a session into a project.
 * Negative attribution (does this session belong elsewhere?) also reads
 * checkpoints, conversation history and error messages, because those are
 * exactly where a foreign workspace path hides.
 */
function attributionText(records: AntigravityRecord[], includeNegative = false): string {
  const parts: string[] = []
  for (const record of records) {
    if (!record || typeof record !== "object") continue
    const type = record.type
    const isUser = record.source === "USER_EXPLICIT" && type === "USER_INPUT"
    const isAssistant = record.source === "MODEL" && type === "PLANNER_RESPONSE"
    const isNegative =
      includeNegative &&
      (type === "CHECKPOINT" || type === "CONVERSATION_HISTORY" || type === "ERROR_MESSAGE")
    if (!isUser && !isAssistant && !isNegative) continue
    if (typeof record.content === "string") parts.push(record.content)
    if (isAssistant && Array.isArray(record.tool_calls)) {
      for (const call of record.tool_calls) {
        if (!call || typeof call !== "object") continue
        const args = (call as { args?: unknown }).args
        if (typeof args === "string") {
          parts.push(args)
        } else if (args && typeof args === "object") {
          try {
            parts.push(JSON.stringify(args))
          } catch {
            // Ignore circular structures.
          }
        }
      }
    }
  }
  return parts.join("\n")
}

const DIRECTORY_BOUNDARIES = new Set([
  "",
  "/",
  '"',
  "'",
  " ",
  "\n",
  "\r",
  "\t",
  "(",
  "[",
  "{",
  ")",
  "]",
  "}",
  ",",
  ";",
])

function containsDirectory(
  records: AntigravityRecord[],
  directory: string,
  includeNegative = false,
): boolean {
  const target = normalizeDirectory(directory)
  if (!target) return false
  const text = normalizeDirectory(attributionText(records, includeNegative))
  let index = text.indexOf(target)
  while (index !== -1) {
    const before = index === 0 ? "" : text[index - 1]
    const after = text[index + target.length]
    if (DIRECTORY_BOUNDARIES.has(before) && DIRECTORY_BOUNDARIES.has(after ?? "")) return true
    index = text.indexOf(target, index + 1)
  }
  return false
}

/**
 * True when the transcript mentions an excluded directory. Positive attribution
 * text only: a checkpoint summary that mentions a foreign project as context
 * should not drop a session that is otherwise about the requested directory.
 * The absolute path is matched first; a relative reference such as
 * `cd RegisterBasedVM` only names the basename, so the basename is matched as a
 * path component too.
 */
function mentionsExcludedDirectory(
  records: AntigravityRecord[],
  directory: string,
): boolean {
  if (containsDirectory(records, directory)) return true
  const target = normalizeDirectory(directory)
  const base = target.slice(target.lastIndexOf("/") + 1)
  if (!base) return false
  const text = normalizeDirectory(attributionText(records))
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`).test(text)
}

/**
 * True when the negative attribution text mentions an absolute path that is
 * neither the requested directory nor a parent/subpath of it. The path does not
 * have to be present in the CLI history index.
 */
function containsOtherDirectory(records: AntigravityRecord[], directory: string): boolean {
  const target = normalizeDirectory(directory)
  if (!target) return false
  const text = normalizeDirectory(attributionText(records, true))
  // A leading `<` marks an XML closing tag (</USER_REQUEST>), not a path.
  const pattern = /(?<![\w:/.<])\/(?!\/)[^\s"'`<>()\[\]{},;]*/g
  for (const match of text.matchAll(pattern)) {
    const candidate = match[0].replace(/[.:]+$/, "")
    if (!candidate || candidate === "/") continue
    if (text[match.index + match[0].length] === ">") continue
    if (candidate === target) continue
    if (candidate.startsWith(`${target}/`)) continue
    if (target.startsWith(`${candidate}/`)) continue
    return true
  }
  return false
}

interface CachedSession {
  id: string
  records: AntigravityRecord[]
  transcriptPath: string
  malformed: number
  truncated: number
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isSessionId(id: string): boolean {
  return SESSION_ID.test(id)
}

/**
 * Candidate transcript paths whose real location stays inside the real brain
 * directory. A lexical path check is not enough: brain/<uuid> can be a symlink
 * to a directory outside the root. realpath resolves symlinks so the comparison
 * is against the actual target. A path that cannot be resolved (missing file,
 * dangling link, permission error) is treated as absent, not as an error.
 */
async function transcriptCandidates(root: string, id: string): Promise<string[]> {
  if (!isSessionId(id)) return []
  let resolvedRoot: string
  try {
    resolvedRoot = await fs.realpath(path.join(root, "brain"))
  } catch {
    return []
  }
  const base = path.join(root, "brain", id, ".system_generated", "logs")
  const candidates = [path.join(base, "transcript_full.jsonl"), path.join(base, "transcript.jsonl")]
  const out: string[] = []
  for (const candidate of candidates) {
    try {
      const resolved = await fs.realpath(candidate)
      if (resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
        out.push(candidate)
      }
    } catch {
      // Missing or unresolvable; treat as not found.
    }
  }
  return out
}

async function findTranscript(root: string, id: string): Promise<string | undefined> {
  for (const candidate of await transcriptCandidates(root, id)) {
    try {
      const stat = await fs.stat(candidate)
      if (stat.isFile()) return candidate
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

async function readTranscriptRecords(file: string): Promise<
  | {
      records: AntigravityRecord[]
      malformed: number
      truncated: number
    }
  | undefined
> {
  try {
    const text = await fs.readFile(file, "utf8")
    const { objects, malformed, truncated } = scanJsonObjectsWithStats(text)
    return { records: objects as AntigravityRecord[], malformed, truncated }
  } catch {
    // An unreadable transcript must not abort the whole root.
    return undefined
  }
}

async function loadHistoryIndex(roots: string[]): Promise<Map<string, string>> {
  const index = new Map<string, string>()
  const seen = new Set<string>()
  for (const root of roots) {
    const historyPath = path.join(path.dirname(root), "antigravity-cli", "history.jsonl")
    if (seen.has(historyPath)) continue
    seen.add(historyPath)
    try {
      const text = await fs.readFile(historyPath, "utf8")
      for (const line of text.split("\n")) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed) as {
            conversationId?: unknown
            workspace?: unknown
          }
          if (typeof parsed.conversationId === "string" && typeof parsed.workspace === "string") {
            index.set(parsed.conversationId, parsed.workspace)
          }
        } catch {
          // Skip malformed history lines.
        }
      }
    } catch {
      // The history file is optional.
    }
  }
  return index
}

function defaultRoots(): string[] {
  const env = process.env.NOIT_ANTIGRAVITY_ROOT
  if (env) return [env]
  return [
    path.join(os.homedir(), ".gemini", "antigravity"),
    path.join(os.homedir(), ".gemini", "antigravity-cli"),
  ]
}

function resolveRoots(root: string | string[] | undefined): string[] {
  if (Array.isArray(root)) return root
  if (root) return [root]
  return defaultRoots()
}

function buildMeta(
  session: CachedSession,
  history: Map<string, string>,
  requestedDirectory: string | undefined,
  includeUnattributed: boolean,
  excludeDirectories: string[],
): SessionMeta {
  const ordered = [...session.records].sort(compareRecords)
  const firstUser = ordered.find(
    (record) =>
      record.source === "USER_EXPLICIT" &&
      record.type === "USER_INPUT" &&
      typeof record.content === "string" &&
      record.content.trim().length > 0,
  )
  const title =
    firstUser && typeof firstUser.content === "string"
      ? firstUser.content.trim().slice(0, 200)
      : undefined
  let created = Number.POSITIVE_INFINITY
  let updated = Number.NEGATIVE_INFINITY
  for (const record of session.records) {
    if (typeof record.created_at !== "string") continue
    const value = Date.parse(record.created_at)
    if (!Number.isFinite(value)) continue
    if (value < created) created = value
    if (value > updated) updated = value
  }
  const time = created <= updated ? { created, updated } : undefined
  const historyWorkspace = history.get(session.id)

  if (excludeDirectories.some((directory) => mentionsExcludedDirectory(session.records, directory))) {
    return {
      id: session.id,
      title,
      directory: "",
      projectID: "antigravity:unattributed",
      time,
      source: "antigravity",
    }
  }

  if (requestedDirectory === undefined) {
    const attributed = historyWorkspace
    if (attributed) {
      return {
        id: session.id,
        title,
        directory: attributed,
        projectID: `antigravity:${normalizeDirectory(attributed)}`,
        time,
        source: "antigravity",
      }
    }
    return {
      id: session.id,
      title,
      directory: "",
      projectID: "antigravity:unattributed",
      time,
      source: "antigravity",
    }
  }

  const target = normalizeDirectory(requestedDirectory)
  const attributed = historyWorkspace
    ? normalizeDirectory(historyWorkspace) === target
    : containsDirectory(session.records, requestedDirectory)
  if (attributed) {
    return {
      id: session.id,
      title,
      directory: requestedDirectory,
      projectID: `antigravity:${target}`,
      time,
      source: "antigravity",
    }
  }
  if (includeUnattributed && !historyWorkspace) {
    // A transcript that mentions a different directory belongs elsewhere even
    // when no history entry names it. Checkpoints count here, because a foreign
    // workspace path often appears only in a checkpoint.
    if (!containsOtherDirectory(session.records, requestedDirectory)) {
      return {
        id: session.id,
        title,
        directory: requestedDirectory,
        projectID: `antigravity:${target}`,
        time,
        source: "antigravity",
      }
    }
  }
  return {
    id: session.id,
    title,
    directory: "",
    projectID: "antigravity:unattributed",
    time,
    source: "antigravity",
  }
}

export function createAntigravityAdapter(
  options: AntigravityAdapterOptions = {},
): AntigravityAdapter {
  const roots = resolveRoots(options.root)
  const includeUnattributed = options.includeUnattributed ?? false
  const excludeDirectories = options.excludeDirectories ?? []
  const debug = emptyDebug()
  const cache = new Map<string, CachedSession>()
  let historyIndexPromise: Promise<Map<string, string>> | undefined

  const historyIndex = (): Promise<Map<string, string>> => {
    if (!historyIndexPromise) historyIndexPromise = loadHistoryIndex(roots)
    return historyIndexPromise
  }

  const loadSession = async (id: string): Promise<CachedSession | undefined> => {
    if (!isSessionId(id)) return undefined
    const cached = cache.get(id)
    if (cached) return cached
    let fallback: CachedSession | undefined
    for (const root of roots) {
      const transcriptPath = await findTranscript(root, id)
      if (!transcriptPath) continue
      const read = await readTranscriptRecords(transcriptPath)
      if (!read) continue
      const session: CachedSession = {
        id,
        records: read.records,
        transcriptPath,
        malformed: read.malformed,
        truncated: read.truncated,
      }
      if (session.records.length > 0) {
        cache.set(id, session)
        return session
      }
      if (!fallback) fallback = session
    }
    if (fallback) cache.set(id, fallback)
    return fallback
  }

  return {
    id: "antigravity",
    name: "Antigravity",
    version: "1.0.0",
    capabilities: {
      listSessions: true,
      findSession: true,
      readSession: true,
      projectIds: true,
    },
    detect() {
      try {
        return roots.some((root) => existsSync(path.join(root, "brain")))
      } catch {
        return false
      }
    },
    normalizeDirectory,
    async listSessions(_projectId, directory) {
      const history = await historyIndex()
      const out: SessionMeta[] = []
      const seen = new Set<string>()
      for (const root of roots) {
        let ids: string[]
        try {
          ids = await fs.readdir(path.join(root, "brain"))
        } catch {
          continue
        }
        for (const id of ids) {
          if (!isSessionId(id) || seen.has(id)) continue
          const session = await loadSession(id)
          if (!session) continue
          seen.add(id)
          out.push(buildMeta(session, history, directory, includeUnattributed, excludeDirectories))
        }
      }
      return out
    },
    /**
     * findSession has no requested directory, so it can only attribute through
     * the CLI history index. Sessions without a history entry are returned as
     * unattributed; use listSessions(directory) for transcript-based attribution.
     */
    async findSession(sessionId) {
      const session = await loadSession(sessionId)
      if (!session) return undefined
      const history = await historyIndex()
      return buildMeta(session, history, undefined, false, excludeDirectories)
    },
    async readSession(sessionId): Promise<SessionPayload> {
      const session = await loadSession(sessionId)
      if (!session) {
        // A missing session must not leave the previous session's counters behind.
        Object.assign(debug, emptyDebug())
        return { messages: [], hasRows: false }
      }
      const transcript = mapRecords(session.records, {
        malformed: session.malformed,
        truncated: session.truncated,
      })
      // Replace the shared counters with this call's values; repeated reads must
      // not accumulate.
      Object.assign(debug, transcript.debug)
      // hasRows means "the transcript contained stored records", not "the
      // transcript produced messages". A checkpoint-only transcript still has
      // rows; callers detect emit-able content with messages.length.
      return { messages: transcript.messages, hasRows: session.records.length > 0 }
    },
    async projectIdsForDirectory(directory) {
      return [`antigravity:${normalizeDirectory(directory)}`]
    },
    debug,
  }
}

/** Production adapter using the real Antigravity stores. */
export const antigravityAdapter: AntigravityAdapter = createAntigravityAdapter()
