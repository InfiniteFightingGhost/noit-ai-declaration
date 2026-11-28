import type { PluginContext } from "../types.ts"

/**
 * Minimal fake PluginContext. Only the fields that export.ts / check.ts /
 * config.ts actually touch are populated; everything else is cast away.
 */
export function createFakeContext(directory: string): PluginContext {
  return {
    location: {
      directory,
      project: { id: "proj_test" },
    },
    app: { version: "0.0.0-test" },
    vcs: {
      diff: async () => ({
        data: [
          {
            file: "src/example.ts",
            patch: "--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old\n+new",
            additions: 1,
            deletions: 1,
            status: "modified",
          },
        ],
      }),
    },
    options: {},
  } as unknown as PluginContext
}
