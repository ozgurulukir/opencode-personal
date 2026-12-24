import { test, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import {
  parseShareUrl,
  runImport,
  shouldAttachShareAuthHeaders,
  transformShareData,
  type ShareData,
} from "../../src/cli/cmd/import"
import { AppRuntime } from "../../src/effect/app-runtime"
import { ProjectID } from "../../src/project/schema"
import { ProjectTable } from "../../src/project/project.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ShareNext } from "../../src/share/share-next"
import { Database } from "../../src/storage/db"
import { tmpdir } from "../fixture/fixture"

// parseShareUrl tests
test("parses valid share URLs", () => {
  expect(parseShareUrl("https://opncd.ai/share/Jsj3hNIW")).toBe("Jsj3hNIW")
  expect(parseShareUrl("https://custom.example.com/share/abc123")).toBe("abc123")
  expect(parseShareUrl("http://localhost:3000/share/test_id-123")).toBe("test_id-123")
})

test("rejects invalid URLs", () => {
  expect(parseShareUrl("https://opncd.ai/s/Jsj3hNIW")).toBeNull() // legacy format
  expect(parseShareUrl("https://opncd.ai/share/")).toBeNull()
  expect(parseShareUrl("https://opncd.ai/share/id/extra")).toBeNull()
  expect(parseShareUrl("not-a-url")).toBeNull()
})

test("only attaches share auth headers for same-origin URLs", () => {
  expect(shouldAttachShareAuthHeaders("https://control.example.com/share/abc", "https://control.example.com")).toBe(
    true,
  )
  expect(shouldAttachShareAuthHeaders("https://other.example.com/share/abc", "https://control.example.com")).toBe(false)
  expect(shouldAttachShareAuthHeaders("https://control.example.com:443/share/abc", "https://control.example.com")).toBe(
    true,
  )
  expect(shouldAttachShareAuthHeaders("not-a-url", "https://control.example.com")).toBe(false)
})

// transformShareData tests
test("transforms share data to storage format", () => {
  const data: ShareData[] = [
    { type: "session", data: { id: "sess-1", title: "Test" } as any },
    { type: "message", data: { id: "msg-1", sessionID: "sess-1" } as any },
    { type: "part", data: { id: "part-1", messageID: "msg-1" } as any },
    { type: "part", data: { id: "part-2", messageID: "msg-1" } as any },
  ]

  const result = transformShareData(data)!

  expect(result.info.id).toBe("sess-1")
  expect(result.messages).toHaveLength(1)
  expect(result.messages[0].parts).toHaveLength(2)
})

test("returns null for invalid share data", () => {
  expect(transformShareData([])).toBeNull()
  expect(transformShareData([{ type: "message", data: {} as any }])).toBeNull()
  expect(transformShareData([{ type: "session", data: { id: "s" } as any }])).toBeNull() // no messages
})

const makeExportData = (prefix: string, messageCount: number, partsPerMessage: number) => ({
  info: {
    id: `ses_${prefix}`,
    slug: `slug-${prefix}`,
    projectID: "proj_other",
    directory: "/tmp",
    title: `Import ${prefix}`,
    version: "1.0.0",
    time: { created: 1000, updated: 2000 },
  },
  messages: Array.from({ length: messageCount }, (_, m) => ({
    info: {
      id: `msg_${prefix}_${m}`,
      sessionID: `ses_${prefix}`,
      role: "user",
      time: { created: 3000 + m },
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude" },
    },
    parts: Array.from({ length: partsPerMessage }, (_, p) => ({
      id: `prt_${prefix}_${m}_${p}`,
      sessionID: `ses_${prefix}`,
      messageID: `msg_${prefix}_${m}`,
      type: "text",
      text: `part ${m}-${p}`,
    })),
  })),
})

const runImportFile = async (file: string, projectID: ProjectID) => {
  // ShareNext.Service is yielded but never called on the local-file path.
  const share = ShareNext.Service.of({
    init: () => Effect.void,
    url: () => Effect.die("unused"),
    request: () => Effect.die("unused"),
    create: () => Effect.die("unused"),
    remove: () => Effect.die("unused"),
  })
  return AppRuntime.runPromise(runImport(file, projectID).pipe(Effect.provideService(ShareNext.Service, share)))
}

test("imports session, messages, and parts with exact row values", async () => {
  await using tmp = await tmpdir()
  const projectID = ProjectID.make("proj_import_basic")
  const now = Date.now()
  Database.use((db) =>
    db
      .insert(ProjectTable)
      .values({ id: projectID, worktree: "/tmp", sandboxes: [], time_created: now, time_updated: now })
      .onConflictDoNothing()
      .run(),
  )
  const file = path.join(tmp.path, "export.json")
  await Bun.write(file, JSON.stringify(makeExportData("basic", 3, 2)))

  await runImportFile(file, projectID)

  const session = Database.use((db) =>
    db
      .select()
      .from(SessionTable)
      .where(Database.eq(SessionTable.id, SessionID.make("ses_basic")))
      .all(),
  )
  expect(session).toHaveLength(1)
  expect(session[0].project_id).toBe(projectID)
  expect(session[0].title).toBe("Import basic")

  const messages = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(Database.eq(MessageTable.session_id, SessionID.make("ses_basic")))
      .all(),
  )
  expect(messages).toHaveLength(3)
  expect(messages.map((m) => [m.id, m.time_created])).toEqual([
    [MessageID.make("msg_basic_0"), 3000],
    [MessageID.make("msg_basic_1"), 3001],
    [MessageID.make("msg_basic_2"), 3002],
  ])
  expect(messages[0].data).toMatchObject({ role: "user", agent: "build" })
  expect(messages[0].data).not.toHaveProperty("id")
  expect(messages[0].data).not.toHaveProperty("sessionID")

  const parts = Database.use((db) =>
    db
      .select()
      .from(PartTable)
      .where(Database.eq(PartTable.session_id, SessionID.make("ses_basic")))
      .all(),
  )
  expect(parts).toHaveLength(6)
  expect(parts[0].id).toBe(PartID.make("prt_basic_0_0"))
  expect(parts[0].message_id).toBe(MessageID.make("msg_basic_0"))
  expect(parts[0].data).toMatchObject({ type: "text", text: "part 0-0" })
  expect(parts[5].id).toBe(PartID.make("prt_basic_2_1"))
  expect(parts[5].data).toMatchObject({ type: "text", text: "part 2-1" })
})

test("imports more than one insert chunk and ignores conflicting rows", async () => {
  await using tmp = await tmpdir()
  const projectID = ProjectID.make("proj_import_bulk")
  const now = Date.now()
  Database.use((db) =>
    db
      .insert(ProjectTable)
      .values({ id: projectID, worktree: "/tmp", sandboxes: [], time_created: now, time_updated: now })
      .onConflictDoNothing()
      .run(),
  )
  const file = path.join(tmp.path, "export.json")
  await Bun.write(file, JSON.stringify(makeExportData("bulk", 450, 2)))

  await runImportFile(file, projectID)

  const messages = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(Database.eq(MessageTable.session_id, SessionID.make("ses_bulk")))
      .all(),
  )
  const parts = Database.use((db) =>
    db
      .select()
      .from(PartTable)
      .where(Database.eq(PartTable.session_id, SessionID.make("ses_bulk")))
      .all(),
  )
  expect(messages).toHaveLength(450)
  expect(parts).toHaveLength(900)

  // Re-import with a conflicting message id whose data differs: onConflictDoNothing
  const modified = makeExportData("bulk", 450, 2)
  modified.messages[0].info.agent = "changed"
  await Bun.write(file, JSON.stringify(modified))
  await runImportFile(file, projectID)

  const first = Database.use((db) =>
    db
      .select()
      .from(MessageTable)
      .where(Database.eq(MessageTable.id, MessageID.make("msg_bulk_0")))
      .get(),
  )
  expect(first?.data.agent).toBe("build")
  expect(
    Database.use((db) =>
      db
        .select()
        .from(MessageTable)
        .where(Database.eq(MessageTable.session_id, SessionID.make("ses_bulk")))
        .all(),
    ),
  ).toHaveLength(450)
})

test("rolls back the whole import when a later part fails validation", async () => {
  await using tmp = await tmpdir()
  const projectID = ProjectID.make("proj_import_atomic")
  const now = Date.now()
  Database.use((db) =>
    db
      .insert(ProjectTable)
      .values({ id: projectID, worktree: "/tmp", sandboxes: [], time_created: now, time_updated: now })
      .onConflictDoNothing()
      .run(),
  )
  const data = makeExportData("atomic", 2, 2)
  ;(data.messages[1].parts[1] as Record<string, unknown>).type = "unknown"
  const file = path.join(tmp.path, "export.json")
  await Bun.write(file, JSON.stringify(data))

  await expect(runImportFile(file, projectID)).rejects.toThrow()

  const sessionID = SessionID.make("ses_atomic")
  expect(
    Database.use((db) => db.select().from(SessionTable).where(Database.eq(SessionTable.id, sessionID)).all()),
  ).toEqual([])
  expect(
    Database.use((db) => db.select().from(MessageTable).where(Database.eq(MessageTable.session_id, sessionID)).all()),
  ).toEqual([])
  expect(
    Database.use((db) => db.select().from(PartTable).where(Database.eq(PartTable.session_id, sessionID)).all()),
  ).toEqual([])
})
