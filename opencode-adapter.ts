import { existsSync } from "node:fs"
import type { HarnessAdapter } from "./adapter.ts"
import {
  databasePath,
  findSession as findDbSession,
  listSessions as listDbSessions,
  normalizeDirectory,
  projectIdsForDirectory as projectIdsForDbDirectory,
  readMessagesDetailed,
  withBusyRetry,
} from "./db.ts"

/**
 * Adapter #1: the opencode SQLite database. Every method delegates to the
 * existing db.ts helpers and keeps their busy-retry behaviour.
 */
export const opencodeAdapter: HarnessAdapter = {
  id: "opencode",
  name: "OpenCode",
  version: "1.0.0",
  capabilities: {
    listSessions: true,
    findSession: true,
    readSession: true,
    projectIds: true,
  },
  detect() {
    try {
      return existsSync(databasePath())
    } catch {
      return false
    }
  },
  normalizeDirectory,
  async listSessions(projectId, directory) {
    return withBusyRetry(() => listDbSessions(projectId, directory))
  },
  async findSession(sessionId) {
    return findDbSession(sessionId)
  },
  async readSession(sessionId) {
    return withBusyRetry(() => readMessagesDetailed(sessionId))
  },
  async projectIdsForDirectory(directory) {
    return projectIdsForDbDirectory(directory)
  },
}
