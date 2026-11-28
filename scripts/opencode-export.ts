import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { registerAdapter } from "../adapter.ts"
import { runBackfill } from "../backfill.ts"
import { loadConfig } from "../config.ts"
import { databasePath } from "../db.ts"
import { runExport } from "../export.ts"
import { opencodeAdapter } from "../opencode-adapter.ts"
import type { PluginContext } from "../types.ts"
import { makeStandaloneContext } from "./standalone-context.ts"

export interface Args {
  directory: string
  projectDirectory: string
  db: string
  help: boolean
}

export function usage(): string {
  return [
    "Usage: node scripts/opencode-export.ts --directory <dir> [options]",
    "",
    "Runs the NOIT backfill and export pipeline against the opencode SQLite",
    "database without an opencode host. The database is opened read-only.",
    "",
    "Options:",
    "  --directory <path>         Directory to write .noit into (required)",
    "  --project-directory <path> Project directory whose sessions are selected.",
    "                             Defaults to --directory.",
    "  --db <path>                opencode database (default: $OPENCODE_DB or",
    `                             ${path.join(os.homedir(), ".local", "share", "opencode", "opencode.db")})`,
    "  --help                     Show this help",
  ].join("\n")
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (!value) throw new Error(`${flag} requires a value`)
  return path.resolve(value)
}

export function parseArgs(argv: string[]): Args {
  let directory: string | undefined
  let projectDirectory: string | undefined
  let db: string | undefined
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      help = true
    } else if (arg === "--directory") {
      directory = requireValue(argv, i, "--directory")
      i += 1
    } else if (arg === "--project-directory") {
      projectDirectory = requireValue(argv, i, "--project-directory")
      i += 1
    } else if (arg === "--db") {
      db = requireValue(argv, i, "--db")
      i += 1
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (!help && !directory) throw new Error("--directory is required")
  return {
    directory: directory ?? process.cwd(),
    projectDirectory: projectDirectory ?? directory ?? process.cwd(),
    db: db ?? databasePath(),
    help,
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv)
  if (args.help) {
    console.log(usage())
    return
  }

  // Point the adapter at the requested database before detect()/reads run.
  process.env.OPENCODE_DB = args.db
  registerAdapter(opencodeAdapter)
  if (!opencodeAdapter.detect()) {
    throw new Error(`No opencode database found at ${args.db}`)
  }

  const ctx: PluginContext = makeStandaloneContext(args.directory, {
    idPrefix: "opencode",
    appVersion: "opencode-standalone",
  })
  const config = await loadConfig(ctx)
  config.project.name = path.basename(args.projectDirectory)
  config.project.directory = args.projectDirectory
  config.backfill.directory = args.projectDirectory
  config.backfill.projectId = undefined
  config.backfill.databasePath = args.db

  const backfill = await runBackfill(ctx, config)
  const exported = await runExport(ctx, config)

  console.log(backfill.message)
  console.log(exported.message)
  console.log(`Project: ${args.projectDirectory}`)
  console.log(`Database: ${args.db}`)
  console.log(`Sessions: ${exported.sessions}`)
  console.log(`Export: ${path.join(args.directory, ".noit", "export", "AI")}`)
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : ""
if (import.meta.url === invokedPath) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
