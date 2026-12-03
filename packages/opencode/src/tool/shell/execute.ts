import { DateTime, Effect, Fiber, Stream } from "effect"
import { createWriteStream } from "node:fs"
import * as Tool from "../tool"
import path from "path"
import { containsPath, type InstanceContext } from "../../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Config } from "@/config/config"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Shell } from "@/shell/shell"
import { ShellID } from "./id"
import * as Truncate from "../truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./prompt"
import { BashArity } from "@/permission/arity"
import { createClientTerminal, releaseClientTerminal } from "@/acp/terminal-backend"
import { SessionEvent } from "@/v2/session-event"
import {
  CWD,
  FILES,
  CMD_FILES,
  resolveWasm,
  parts,
  source,
  commands,
  unquote,
  home,
  expand,
  provider,
  dynamic,
  prefix,
  pathArgs,
  preview,
  tail,
  log,
} from "./helpers"

const DEFAULT_TIMEOUT = Flag.OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 2 * 60 * 1000

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/web-tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan) {
  if (scan.dirs.size > 0) {
    const globs = Array.from(scan.dirs).map((dir) => {
      if (process.platform === "win32") return AppFileSystem.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {},
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {},
  })
})

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform === "win32" && Shell.ps(shell)) {
    return ChildProcess.make(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      cwd,
      env,
      stdin: "ignore",
      detached: false,
    })
  }

  return ChildProcess.make(command, [], {
    shell,
    cwd,
    env,
    stdin: "ignore",
    detached: process.platform !== "win32",
  })
}

export function createShellTool(
  config: Config.Interface,
  fs: AppFileSystem.Interface,
  trunc: Truncate.Interface,
  plugin: Plugin.Interface,
  spawner: ChildProcessSpawner["Service"],
) {
  return Effect.gen(function* () {
    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return AppFileSystem.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && AppFileSystem.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return AppFileSystem.normalizePath(path.resolve(root, AppFileSystem.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))
      const transparent = new Set(["builtin", "command", "exec"])
      let effectiveCwd = cwd

      for (const node of commands(root)) {
        let command = parts(node)
        if (!ps && shellKind !== "cmd") {
          while (command.length > 1 && transparent.has(command[0]?.text ?? "")) {
            command = command.slice(1)
          }
        }
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        let dynamicCwd = false
        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, effectiveCwd, ps, shell)
            log.info("resolved path", { arg, resolved })
            if (!resolved) {
              if (CWD.has(cmd)) dynamicCwd = true
              continue
            }
            if (CWD.has(cmd)) {
              effectiveCwd = resolved
            }
            if (containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd) || dynamicCwd)) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      return {
        ...process.env,
        ...extra.env,
      }
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        description?: string
      },
      ctx: Tool.Context,
    ) {
      const description = input.description || input.command
      const limits = yield* trunc.limits()
      const keep = limits.maxBytes * 2
      let full = ""
      let last = ""
      const list: Chunk[] = []
      let used = 0
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let cut = false
      // Set by the creation-time error listener; an errored stream is already
      // destroyed (fd released), so end() would never fire its callback.
      let sinkErrored = false
      // Idempotent teardown shared by the scope finalizer and the happy-path
      // drain — whichever runs first initiates the end(), the other awaits it.
      let sinkDone: Promise<void> | undefined
      const closeSink = () => {
        if (!sink || sinkDone) return sinkDone ?? Promise.resolve()
        const stream = sink
        sinkDone = sinkErrored
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              stream.end(() => resolve())
              stream.on("error", () => resolve())
            })
        return sinkDone
      }
      let expired = false
      let aborted = false

      yield* ctx.metadata({
        metadata: {
          output: "",
          description,
        },
      })

      const clientTerminal = yield* Effect.promise(() =>
        createClientTerminal({
          sessionID: ctx.sessionID,
          callID: ctx.callID ?? "shell",
          command: input.shell,
          args: Shell.args(input.shell, input.command, input.cwd),
          cwd: input.cwd,
          env: input.env,
          outputByteLimit: keep,
        }),
      )

      if (ctx.extra?.sync) {
        yield* ctx.extra.sync.run(SessionEvent.Shell.Started.Sync, {
          sessionID: ctx.sessionID,
          timestamp: DateTime.makeUnsafe(Date.now()),
          callID: ctx.callID ?? "shell",
          command: input.command,
        })
      }

      if (clientTerminal) {
        const abort = Effect.callback<void>((resume) => {
          if (ctx.abort.aborted) return resume(Effect.void)
          const handler = () => resume(Effect.void)
          ctx.abort.addEventListener("abort", handler, { once: true })
          return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
        })
        const exit = yield* Effect.raceAll([
          Effect.promise(() => clientTerminal.terminal.waitForExit()).pipe(
            Effect.map((result) => ({ kind: "exit" as const, result })),
          ),
          abort.pipe(Effect.map(() => ({ kind: "abort" as const }))),
          Effect.sleep(`${input.timeout + 100} millis`).pipe(Effect.map(() => ({ kind: "timeout" as const }))),
        ])
        const result =
          exit.kind === "exit"
            ? exit.result
            : yield* Effect.promise(() => clientTerminal.terminal.kill()).pipe(
                Effect.andThen(() => Effect.promise(() => clientTerminal.terminal.waitForExit())),
              )
        const terminalOutput = yield* Effect.promise(() => clientTerminal.terminal.currentOutput()).pipe(
          Effect.ensuring(Effect.promise(() => releaseClientTerminal(clientTerminal))),
        )
        const output = terminalOutput.output || "(no output)"
        const metadata = [
          ...(result.exitCode !== undefined && result.exitCode !== null && result.exitCode !== 0
            ? [`Exit code: ${result.exitCode}`]
            : []),
          ...(exit.kind === "timeout"
            ? [`shell tool terminated command after exceeding timeout ${input.timeout} ms.`]
            : []),
          ...(exit.kind === "abort" ? ["User aborted the command"] : []),
        ]
        const finalOutput =
          metadata.length > 0 ? `${output}\n\n<shell_metadata>\n${metadata.join("\n")}\n</shell_metadata>` : output
        if (ctx.extra?.sync) {
          yield* ctx.extra.sync.run(SessionEvent.Shell.Ended.Sync, {
            sessionID: ctx.sessionID,
            timestamp: DateTime.makeUnsafe(Date.now()),
            callID: clientTerminal.callID,
            output: finalOutput,
          })
        }
        return {
          title: description,
          metadata: {
            output: terminalOutput.output ?? "",
            exit: result.exitCode ?? null,
            description,
            truncated: terminalOutput.truncated,
          },
          output: finalOutput,
        }
      }

      const code: number | null = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(cmd(input.shell, input.command, input.cwd, input.env))

          // Close the truncation sink on every exit path — interruption,
          // timeout, or a defect must not leak the open file descriptor. The
          // happy-path drain below awaits the same end().
          yield* Effect.addFinalizer(() => Effect.promise(() => closeSink()))

          const outputFiber = yield* Effect.forkScoped(
            Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
              const size = Buffer.byteLength(chunk, "utf-8")
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              if (file) {
                const stream = sink
                // Respect WriteStream backpressure: pause the output consumer
                // on "drain" instead of buffering unboundedly on a slow disk.
                if (stream && !stream.write(chunk)) {
                  return Effect.callback<void>((resume) => {
                    const done = () => resume(Effect.void)
                    stream.once("drain", done)
                    stream.once("error", done)
                    stream.once("close", done)
                    return Effect.sync(() => {
                      stream.off("drain", done)
                      stream.off("error", done)
                      stream.off("close", done)
                    })
                  })
                }
              } else {
                full += chunk
                if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                  return trunc.write(full).pipe(
                    Effect.andThen((next) =>
                      Effect.sync(() => {
                      file = next
                      cut = true
                      sink = createWriteStream(next, { flags: "a" })
                      // An async open/write error (ENOSPC, EACCES) before the
                      // happy-path drain at the end of run() would otherwise
                      // surface as an uncaught "error" event and crash.
                      sink.on("error", (err) => {
                        sinkErrored = true
                        log.warn("shell output sink failed", { file: next, error: String(err) })
                      })
                      full = ""
                      }),
                    ),
                    Effect.andThen(
                      ctx.metadata({
                        metadata: {
                          output: last,
                          description,
                        },
                      }),
                    ),
                  )
                }
              }

              return ctx.metadata({
                metadata: {
                  output: last,
                  description,
                },
              })
            }),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const exit = yield* Effect.raceAll([
            handle.exitCode.pipe(Effect.map((code) => ({ kind: "exit" as const, code }))),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
          ])

          if (exit.kind === "abort") {
            aborted = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }
          if (exit.kind === "timeout") {
            expired = true
            yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.orDie)
          }

          // Node can emit "exit" before stdio "close", so output buffered after
          // exitCode resolves would be dropped when the scope closes. Give the
          // consumer a bounded, non-failing grace period to drain trailing output.
          // A stream that never closes (e.g. a detached child holding the pipe
          // open) must not stall the tool call, and a timeout must never become a
          // defect through the enclosing orDie — timeoutOption keeps the error
          // channel empty on expiry. Normal runs drain immediately and pay none
          // of this grace period.
          yield* Fiber.join(outputFiber).pipe(Effect.timeoutOption("2 seconds"))

          return exit.kind === "exit" ? exit.code : null
        }),
      ).pipe(Effect.orDie)

      const meta: string[] = []
      if (expired) {
        meta.push(
          `shell tool terminated command after exceeding timeout ${input.timeout} ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
        )
      }
      if (code !== null && code !== 0) meta.push(`Exit code: ${code}`)
      if (aborted) meta.push("User aborted the command")
      const raw = list.map((item) => item.text).join("")
      const end = tail(raw, limits.maxLines, limits.maxBytes)
      if (end.cut) cut = true
      if (!file && end.cut) {
        file = yield* trunc.write(raw)
      }

      let output = end.text
      if (!output) output = "(no output)"

      if (cut && file) {
        output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output
      }

      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      if (sink) {
        yield* Effect.promise(() => closeSink())
      }

      if (ctx.extra?.sync) {
        yield* ctx.extra.sync.run(SessionEvent.Shell.Ended.Sync, {
          sessionID: ctx.sessionID,
          timestamp: DateTime.makeUnsafe(Date.now()),
          callID: ctx.callID ?? "shell",
          output,
        })
      }

      return {
        title: description,
        metadata: {
          output: last || preview(output),
          exit: code,
          description,
          truncated: cut,
          ...(cut && file ? { outputPath: file } : {}),
        },
        output,
      }
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(name, process.platform, limits)
        log.info("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const executeInstance = yield* InstanceState.context
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, executeInstance.directory, shell)
                : executeInstance.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? DEFAULT_TIMEOUT
              const ps = Shell.ps(shell)
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, executeInstance)
                  if (!containsPath(cwd, executeInstance)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan)
                }),
              )

              return yield* run(
                {
                  shell,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                  description: params.description,
                },
                ctx,
              )
            }),
        }
      })
  })
}
