import { normalizeDirectory } from "../db.ts"
import type { PluginContext } from "../types.ts"

export interface StandaloneContextOptions {
  /** Project id prefix, e.g. "opencode" or "antigravity". */
  idPrefix: string
  /** Reported as ctx.app.version by the stand-in host. */
  appVersion: string
}

/**
 * A minimal stand-in for the opencode plugin context. The backfill/export core
 * only reads storage, location, session and vcs; the registered adapter is
 * independent of the opencode host.
 */
export function makeStandaloneContext(
  directory: string,
  options: StandaloneContextOptions,
): PluginContext {
  const storage = new Map<string, unknown>()
  const projectId = `${options.idPrefix}:${normalizeDirectory(directory)}`
  const context = {
    location: {
      directory,
      project: { id: projectId, directory, canonical: directory },
    },
    app: { version: options.appVersion },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value)
      },
      remove: async (key: string) => {
        storage.delete(key)
      },
      scan: async () => ({ entries: [] }),
    },
    vcs: {
      diff: async () => {
        throw new Error("VCS is unavailable in the standalone exporter")
      },
    },
    session: {},
  }
  return context as unknown as PluginContext
}
