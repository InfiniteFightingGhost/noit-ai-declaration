import os from "node:os"
import path from "node:path"
import { registerAdapter } from "../adapter.ts"
import { createAntigravityAdapter } from "../antigravity-adapter.ts"
import { runBackfill } from "../backfill.ts"
import { loadConfig } from "../config.ts"
import { runExport } from "../export.ts"
import { normalizeDirectory } from "../db.ts"
import { makeStandaloneContext } from "./standalone-context.ts"

interface Args {
  root: string
  directory: string
  attributionDirectory: string | undefined
  excludeDirectories: string[]
  includeUnattributed: boolean
  force: boolean
  help: boolean
}

function usage(): string {
  return [
    "Usage: node scripts/antigravity-export.ts [options]",
    "",
    "Runs the NOIT backfill and export pipeline against an Antigravity store",
    "without an opencode host. The Antigravity adapter is registered only in",
    "this process; the plugin's opencode behaviour is unchanged.",
    "",
    "Options:",
    "  --root <path>              Antigravity root (default: ~/.gemini/antigravity)",
    "  --directory <path>         Directory to write .noit into (default: cwd)",
    "  --attribution-directory <path>",
    "                             Directory whose sessions are selected. Defaults to",
    "                             --directory. Use this to export a real project's",
    "                             sessions into a separate output directory.",
    "  --exclude-directory <path> Drop sessions whose transcript mentions this",
    "                             directory. Repeatable.",
    "  --include-unattributed     Also attribute sessions with no workspace signal",
    "  --force                    Re-import sessions already recorded in .noit",
    "  --help                     Show this help",
  ].join("\n")
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    root: process.env.NOIT_ANTIGRAVITY_ROOT ?? path.join(os.homedir(), ".gemini", "antigravity"),
    directory: process.cwd(),
    attributionDirectory: undefined,
    excludeDirectories: [],
    includeUnattributed: false,
    force: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      args.help = true
    } else if (arg === "--include-unattributed") {
      args.includeUnattributed = true
    } else if (arg === "--force") {
      args.force = true
    } else if (arg === "--root") {
      const value = argv[i + 1]
      if (!value) throw new Error("--root requires a value")
      args.root = path.resolve(value)
      i += 1
    } else if (arg === "--directory") {
      const value = argv[i + 1]
      if (!value) throw new Error("--directory requires a value")
      args.directory = path.resolve(value)
      i += 1
    } else if (arg === "--attribution-directory") {
      const value = argv[i + 1]
      if (!value) throw new Error("--attribution-directory requires a value")
      args.attributionDirectory = path.resolve(value)
      i += 1
    } else if (arg === "--exclude-directory") {
      const value = argv[i + 1]
      if (!value) throw new Error("--exclude-directory requires a value")
      args.excludeDirectories.push(path.resolve(value))
      i += 1
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(usage())
    return
  }

  const adapter = createAntigravityAdapter({
    root: args.root,
    includeUnattributed: args.includeUnattributed,
    excludeDirectories: args.excludeDirectories,
  })
  if (!adapter.detect()) {
    throw new Error(`No Antigravity brain directory found under ${args.root}`)
  }
  registerAdapter(adapter)

  const ctx = makeStandaloneContext(args.directory, {
    idPrefix: "antigravity",
    appVersion: "antigravity-standalone",
  })
  const config = await loadConfig(ctx)
  if (args.attributionDirectory) {
    config.backfill.directory = args.attributionDirectory
    config.backfill.projectId = `antigravity:${normalizeDirectory(args.attributionDirectory)}`
  }
  const backfill = await runBackfill(ctx, config, { force: args.force })
  const exported = await runExport(ctx, config)

  const noitDir = path.join(args.directory, ".noit")
  console.log(backfill.message)
  console.log(exported.message)
  console.log(`Antigravity root: ${args.root}`)
  console.log(`NOIT output: ${noitDir}`)
  console.log(`Raw sessions: ${path.join(noitDir, "raw", "sessions")}`)
  console.log(`Export: ${path.join(noitDir, "export", "AI")}`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
