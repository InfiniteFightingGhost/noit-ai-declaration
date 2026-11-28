import { opencodeAdapter } from "./opencode-adapter.ts"

/** Where a session row came from. "db" is the generic fallback used by backfill. */
export type SessionSource = "session_v2" | "session" | "api" | "db" | "antigravity"

/** The session metadata the core needs, independent of the harness storage. */
export interface SessionMeta {
  id: string
  title?: string
  parentID?: string
  projectID?: string
  directory?: string
  time?: { created?: number; updated?: number }
  version?: string
  source?: SessionSource
  location?: { directory?: string }
}

/** Raw messages plus whether the session had any stored rows at all. */
export interface SessionPayload {
  messages: unknown[]
  hasRows: boolean
}

export interface HarnessCapabilities {
  listSessions: boolean
  findSession: boolean
  readSession: boolean
  projectIds: boolean
}

/**
 * The read layer the core needs from a harness. The plugin's live capture hooks
 * stay opencode-specific; this interface only covers listing and reading
 * sessions so backfill/export can target another harness later.
 */
export interface HarnessAdapter {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly capabilities: HarnessCapabilities
  detect(): boolean
  normalizeDirectory(value: string | null | undefined): string
  listSessions(projectId: string | undefined, directory: string): Promise<SessionMeta[]>
  findSession(sessionId: string): Promise<SessionMeta | undefined>
  readSession(sessionId: string): Promise<SessionPayload>
  projectIdsForDirectory(directory: string): Promise<string[]>
}

const adapters: HarnessAdapter[] = [opencodeAdapter]

/** Register or replace an adapter. New adapters are preferred over the default. */
export function registerAdapter(adapter: HarnessAdapter): void {
  const index = adapters.findIndex((candidate) => candidate.id === adapter.id)
  if (index >= 0) adapters[index] = adapter
  else adapters.unshift(adapter)
}

export function unregisterAdapter(id: string): void {
  const index = adapters.findIndex((candidate) => candidate.id === id)
  if (index >= 0) adapters.splice(index, 1)
}

export function registeredAdapters(): HarnessAdapter[] {
  return [...adapters]
}

/**
 * Resolve the first adapter that detects its storage. opencode is the default
 * fallback so a missing database still degrades to empty reads instead of
 * failing the plugin.
 */
export function resolveAdapter(): HarnessAdapter {
  for (const adapter of adapters) {
    try {
      if (adapter.detect()) return adapter
    } catch {}
  }
  return opencodeAdapter
}
