import { EventEmitter } from "events"
import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import { RunCommand } from "./cli/cmd/run"
import { GenerateCommand } from "./cli/cmd/generate"
import * as Log from "@opencode-ai/core/util/log"
import { ConsoleCommand } from "./cli/cmd/account"
import { ProvidersCommand } from "./cli/cmd/providers"
import { AgentCommand } from "./cli/cmd/agent"
import { UninstallCommand } from "./cli/cmd/uninstall"
import { ModelsCommand } from "./cli/cmd/models"
import { UI } from "./cli/ui"
import { Installation } from "./installation"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { NamedError } from "@opencode-ai/core/util/error"
import { FormatError } from "./cli/error"
import { ServeCommand } from "./cli/cmd/serve"
import { DebugCommand } from "./cli/cmd/debug"
import { StatsCommand } from "./cli/cmd/stats"
import { McpCommand } from "./cli/cmd/mcp"
import { GithubCommand } from "./cli/cmd/github"
import { ExportCommand } from "./cli/cmd/export"
import { ImportCommand } from "./cli/cmd/import"
import { AttachCommand } from "./cli/cmd/tui/attach"
import { TuiThreadCommand } from "./cli/cmd/tui/thread"
import { AcpCommand } from "./cli/cmd/acp"
import { EOL } from "os"
import { WebCommand } from "./cli/cmd/web"
import { PrCommand } from "./cli/cmd/pr"
import { SessionCommand } from "./cli/cmd/session"
import { DbCommand } from "./cli/cmd/db"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { JsonMigration } from "@/storage/json-migration"
import { Database } from "@/storage/db"
import { DataMigrationTable } from "@/data-migration.sql"
import { ProjectTable } from "@/project/project.sql"
import { eq } from "drizzle-orm"
import { errorMessage } from "./util/error"
import { PluginCommand } from "./cli/cmd/plug"
import { Heap } from "./cli/heap"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { ensureProcessMetadata } from "@opencode-ai/core/util/opencode-process"
import { setupOpenTUILib } from "@/util/opentui-lib"

// AbortSignal.any() creates internal EventTarget listeners on constituent
// signals. When a long-lived signal (e.g. session-level) is reused across many
// requests, these listeners accumulate because AbortSignal.any() only uses
// { once: true } for the firing signal — if the signal never fires, listeners
// persist. Raise the default to avoid spurious MaxListenersExceededWarning.
EventEmitter.defaultMaxListeners = 100

const processMetadata = ensureProcessMetadata("main")

process.on("unhandledRejection", (e) => {
  Log.Default.error("rejection", {
    e: errorMessage(e),
  })
})

process.on("uncaughtException", (e) => {
  Log.Default.error("exception", {
    e: errorMessage(e),
  })
})

const args = hideBin(process.argv)

function show(out: string) {
  const text = out.trimStart()
  if (!text.startsWith("opencode ")) {
    process.stderr.write(UI.logo() + EOL + EOL)
    process.stderr.write(text)
    return
  }
  process.stderr.write(out)
}

const cli = yargs(args)
  .parserConfiguration({ "populate--": true })
  .scriptName("opencode")
  .wrap(100)
  .help("help", "show help")
  .alias("help", "h")
  .version("version", "show version number", InstallationVersion)
  .alias("version", "v")
  .option("print-logs", {
    describe: "print logs to stderr",
    type: "boolean",
  })
  .option("log-level", {
    describe: "log level",
    type: "string",
    choices: ["DEBUG", "INFO", "WARN", "ERROR"],
  })
  .option("pure", {
    describe: "run without external plugins",
    type: "boolean",
  })
  .middleware(async (opts) => {
    if (opts.pure) {
      process.env.OPENCODE_PURE = "1"
    }

    await Log.init({
      print: process.argv.includes("--print-logs"),
      dev: Installation.isLocal(),
      level: (() => {
        if (opts.logLevel) return opts.logLevel as Log.Level
        if (Installation.isLocal()) return "DEBUG"
        return "INFO"
      })(),
    })

    Heap.start()

    process.env.AGENT = "1"
    process.env.OPENCODE = "1"
    process.env.OPENCODE_PID = String(process.pid)

    Log.Default.info("opencode", {
      version: InstallationVersion,
      args: process.argv.slice(2),
      process_role: processMetadata.processRole,
      run_id: processMetadata.runID,
    })

    // Gate the one-shot import on an in-DB completion marker written in the
    // SAME transaction as the imported rows (data_migration.json-import): the
    // old file-existence gate permanently skipped the import after a crash
    // mid-import, because Database.Client() creates the file and commits the
    // schema migrations before any data moves. The import is idempotent
    // (conflict-nothing upserts), so re-running after a crash is safe. A DB
    // that already holds data from a pre-marker version gets the marker
    // backfilled: re-running the import there would be one wasted full scan
    // (idempotent, no dupes), but it would also permanently suppress the
    // legacy JSON of a DB damaged by the old skip bug whose user kept using
    // the old version afterwards — the backfill preserves that status quo,
    // and `opencode db migrate` remains the manual escape hatch. An
    // ephemeral :memory: DB skips the migration entirely.
    if (Database.Path !== ":memory:") {
      const markerDone = Database.use((db) =>
        db
          .select({ name: DataMigrationTable.name })
          .from(DataMigrationTable)
          .where(eq(DataMigrationTable.name, JsonMigration.JSON_IMPORT_MARKER))
          .get(),
      )
      if (!markerDone) {
        const populated = Database.use((db) => db.select({ id: ProjectTable.id }).from(ProjectTable).limit(1).get())
        if (populated) {
          Database.use((db) =>
            db
              .insert(DataMigrationTable)
              .values({ name: JsonMigration.JSON_IMPORT_MARKER, time_completed: Date.now() })
              .onConflictDoNothing()
              .run(),
          )
        } else {
          const tty = process.stderr.isTTY
          process.stderr.write("Performing one time database migration, may take a few minutes..." + EOL)
          const width = 36
          const orange = "\x1b[38;5;214m"
          const muted = "\x1b[0;2m"
          const reset = "\x1b[0m"
          let last = -1
          if (tty) process.stderr.write("\x1b[?25l")
          let stats: Awaited<ReturnType<typeof JsonMigration.run>>
          try {
            stats = await JsonMigration.run(drizzle({ client: Database.Client().$client }), {
              progress: (event) => {
                const percent = Math.floor((event.current / event.total) * 100)
                if (percent === last && event.current !== event.total) return
                last = percent
                if (tty) {
                  const fill = Math.round((percent / 100) * width)
                  const bar = `${"■".repeat(fill)}${"･".repeat(width - fill)}`
                  process.stderr.write(
                    `\r${orange}${bar} ${percent.toString().padStart(3)}%${reset} ${muted}${event.label.padEnd(12)} ${event.current}/${event.total}${reset}`,
                  )
                  if (event.current === event.total) process.stderr.write("\n")
                } else {
                  process.stderr.write(`sqlite-migration:${percent}${EOL}`)
                }
              },
            })
          } finally {
            if (tty) process.stderr.write("\x1b[?25h")
            else {
              process.stderr.write(`sqlite-migration:done${EOL}`)
            }
          }
          process.stderr.write("Database migration complete." + EOL)
          if (stats.errors.length > 0) {
            process.stderr.write(
              `Warning: ${stats.errors.length} item(s) could not be migrated and could not be retried on the next boot; see the log file for details.` +
                EOL,
            )
          }
        }
      }
    }
  })
  .usage("")
  .completion("completion", "generate shell completion script")
  .command(AcpCommand)
  .command(McpCommand)
  .command(TuiThreadCommand)
  .command(AttachCommand)
  .command(RunCommand)
  .command(GenerateCommand)
  .command(DebugCommand)
  .command(ConsoleCommand)
  .command(ProvidersCommand)
  .command(AgentCommand)
  .command(UninstallCommand)
  .command(ServeCommand)
  .command(WebCommand)
  .command(ModelsCommand)
  .command(StatsCommand)
  .command(ExportCommand)
  .command(ImportCommand)
  .command(GithubCommand)
  .command(PrCommand)
  .command(SessionCommand)
  .command(PluginCommand)
  .command(DbCommand)
  .fail((msg, err) => {
    if (
      msg?.startsWith("Unknown argument") ||
      msg?.startsWith("Not enough non-option arguments") ||
      msg?.startsWith("Invalid values:")
    ) {
      if (err) throw err
      cli.showHelp(show)
    }
    if (err) throw err
    process.exit(1)
  })
  .strict()

try {
  await setupOpenTUILib()

  if (args.includes("-h") || args.includes("--help")) {
    await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
      if (err) throw err
      if (!out) return
      show(out)
    })
  } else {
    await cli.parseAsync()
  }
} catch (e) {
  let data: Record<string, any> = {}
  if (e instanceof NamedError) {
    const obj = e.toObject()
    Object.assign(data, {
      ...obj.data,
    })
  }

  if (e instanceof Error) {
    Object.assign(data, {
      name: e.name,
      message: e.message,
      cause: e.cause?.toString(),
      stack: e.stack,
    })
  }

  if (e instanceof ResolveMessage) {
    Object.assign(data, {
      name: e.name,
      message: e.message,
      code: e.code,
      specifier: e.specifier,
      referrer: e.referrer,
      position: e.position,
      importKind: e.importKind,
    })
  }
  Log.Default.error("fatal", data)
  const formatted = FormatError(e)
  if (formatted) UI.error(formatted)
  if (formatted === undefined) {
    UI.error("Unexpected error, check log file at " + Log.file() + " for more details" + EOL)
    process.stderr.write(errorMessage(e) + EOL)
  }
  process.exitCode = 1
} finally {
  // Some subprocesses don't react properly to SIGTERM and similar signals.
  // Most notably, some docker-container-based MCP servers don't handle such signals unless
  // run using `docker run --init`.
  // Explicitly exit to avoid any hanging subprocesses. Honor the recorded
  // exit code: a bare process.exit() exits 0 regardless of process.exitCode,
  // which made every recorded failure (bad --fork/--session, chdir failure,
  // fatal errors) observe as success.
  process.exit(process.exitCode ?? 0)
}
