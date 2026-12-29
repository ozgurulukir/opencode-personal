import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core"
import { readFileSync, readdirSync } from "fs"
import path from "path"
import { EventTable } from "../../src/sync/event.sql"
import { SessionTable } from "../../src/session/session.sql"
import { WorkspaceTable } from "../../src/control-plane/workspace.sql"

const migrationDir = path.join(import.meta.dirname, "../../migration")
const target = "20261224140206_add_hot_query_indexes"
const listByProjectTarget = "20261225090916_add_session_project_time_updated_idx"
const dropRedundantIndexTarget = "20261225184000_drop_session_project_idx"
const orderIndexTarget = "20261229164221_add_session_project_time_created_id_idx"

const expectedIndexes = [
  { name: "event_aggregate_seq_idx", table: "event", columns: ["aggregate_id", "seq"] },
  { name: "session_time_updated_idx", table: "session", columns: ["time_updated", "id"] },
  { name: "session_project_time_updated_idx", table: "session", columns: ["project_id", "time_updated"] },
  { name: "workspace_project_idx", table: "workspace", columns: ["project_id"] },
] as const

const hotQueries = [
  {
    name: "SyncHttpApi.history",
    sql: "SELECT * FROM event WHERE aggregate_id IN (SELECT id FROM session WHERE project_id = ?) ORDER BY seq ASC LIMIT 1000",
    index: "event_aggregate_seq_idx",
  },
  {
    name: "Session.listGlobal",
    sql: "SELECT * FROM session ORDER BY time_updated DESC, id DESC LIMIT 100",
    index: "session_time_updated_idx",
  },
  {
    name: "Workspace.listByProject",
    sql: "SELECT * FROM workspace WHERE project_id = ?",
    index: "workspace_project_idx",
  },
] as const

function migrations() {
  return readdirSync(migrationDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      timestamp: Number(entry.name.split("_")[0]),
      sql: readFileSync(path.join(migrationDir, entry.name, "migration.sql"), "utf-8"),
    }))
    .sort((a, b) => a.timestamp - b.timestamp)
}

function explain(sqlite: Database, sql: string, ...params: (string | number)[]) {
  return sqlite
    .query(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...(params.length > 0 ? params : ["proj_1"]))
    .map((row) => (row as { detail: string }).detail)
    .join(" | ")
}

function indexNames(sqlite: Database) {
  return sqlite
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all()
    .map((row) => row.name)
}

function schemaIndexColumns(table: SQLiteTable, name: string) {
  return getTableConfig(table)
    .indexes.find((index) => index.config.name === name)
    ?.config.columns.map((column) => ("name" in column ? column.name : undefined))
}

describe("hot query indexes", () => {
  test("migration creates the hot query indexes", () => {
    const entries = migrations()
    const index = entries.findIndex((entry) => entry.name === target)
    expect(index).toBeGreaterThan(0)

    const throughNewIndex = entries.findIndex((entry) => entry.name === listByProjectTarget)
    expect(throughNewIndex).toBeGreaterThan(index)
    const sql = entries
      .slice(0, throughNewIndex + 1)
      .map((entry) => entry.sql)
      .join("\n")
    expect(entries[throughNewIndex].sql).toContain(
      "CREATE INDEX `session_project_time_updated_idx` ON `session` (`project_id`,`time_updated`)",
    )
    for (const { name, table, columns } of expectedIndexes) {
      expect(sql).toMatch(
        new RegExp(`CREATE INDEX \`${name}\` ON \`${table}\` \\(${columns.map((c) => `\`${c}\``).join(",")}\\)`),
      )
    }
  })

  test("migration drops the redundant single-column session_project_idx", () => {
    const entries = migrations()
    const split = entries.findIndex((entry) => entry.name === dropRedundantIndexTarget)
    expect(split).toBeGreaterThan(0)
    expect(entries[split].sql).toContain("DROP INDEX `session_project_idx`;")
    expect(entries.slice(0, split).map((entry) => entry.sql).join("\n")).toContain(
      "CREATE INDEX `session_project_idx` ON `session` (`project_id`)",
    )

    const before = new Database(":memory:")
    migrate(drizzle({ client: before }), entries.slice(0, split))
    expect(indexNames(before)).toContain("session_project_idx")
    before.close()

    const after = new Database(":memory:")
    migrate(drizzle({ client: after }), entries)
    expect(indexNames(after)).not.toContain("session_project_idx")
    expect(indexNames(after)).toContain("session_project_time_updated_idx")
    after.close()
  })

  test("Drizzle schema declares the same indexes", () => {
    const tables: Record<string, SQLiteTable> = {
      event: EventTable,
      session: SessionTable,
      workspace: WorkspaceTable,
    }
    for (const { name, table, columns } of expectedIndexes) {
      expect(schemaIndexColumns(tables[table], name)).toEqual([...columns])
    }
  })

  test("EXPLAIN QUERY PLAN uses the indexes for the hot queries", () => {
    const entries = migrations()
    const split = entries.findIndex((entry) => entry.name === target)
    expect(split).toBeGreaterThan(0)

    const before = new Database(":memory:")
    migrate(drizzle({ client: before }), entries.slice(0, split))
    for (const { name, sql, index } of hotQueries) {
      expect(explain(before, sql), `${name} before migration`).not.toContain(`USING INDEX ${index}`)
    }
    before.close()

    const after = new Database(":memory:")
    migrate(drizzle({ client: after }), entries)
    for (const { name, sql, index } of hotQueries) {
      expect(explain(after, sql), `${name} after migration`).toContain(`USING INDEX ${index}`)
    }
    after.close()
  })

  test("EXPLAIN QUERY PLAN uses the composite index for Session.listByProject", () => {
    // Mirrors Session.listByProject: project_id filter + time_updated DESC LIMIT 100.
    const sql = "SELECT * FROM session WHERE project_id = ? ORDER BY time_updated DESC LIMIT 100"
    const entries = migrations()
    const split = entries.findIndex((entry) => entry.name === listByProjectTarget)
    expect(split).toBeGreaterThan(0)

    const before = new Database(":memory:")
    migrate(drizzle({ client: before }), entries.slice(0, split))
    const beforePlan = explain(before, sql)
    expect(beforePlan).toContain("USE TEMP B-TREE FOR ORDER BY")
    before.close()

    const after = new Database(":memory:")
    migrate(drizzle({ client: after }), entries)
    const afterPlan = explain(after, sql)
    expect(afterPlan).toContain("USING INDEX session_project_time_updated_idx")
    expect(afterPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY")
    after.close()
  })

  test("EXPLAIN QUERY PLAN uses the composite index for the V2 session list range scan", () => {
    // Mirrors V2Session.list with project_id + time_updated >= start (30-day window).
    const sql = "SELECT * FROM session WHERE project_id = ? AND time_updated >= ? ORDER BY time_updated DESC LIMIT 100"
    const entries = migrations()
    const split = entries.findIndex((entry) => entry.name === listByProjectTarget)
    expect(split).toBeGreaterThan(0)

    const before = new Database(":memory:")
    migrate(drizzle({ client: before }), entries.slice(0, split))
    const beforePlan = explain(before, sql, "proj_1", 0)
    expect(beforePlan).toContain("USE TEMP B-TREE FOR ORDER BY")
    before.close()

    const after = new Database(":memory:")
    migrate(drizzle({ client: after }), entries)
    const afterPlan = explain(after, sql, "proj_1", 0)
    expect(afterPlan).toContain("USING INDEX session_project_time_updated_idx (project_id=? AND time_updated>?)")
    expect(afterPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY")
    after.close()
  })

  test("EXPLAIN QUERY PLAN uses the composite index for plain project_id lookups after drop", () => {
    // Mirrors SyncHttpApi.history subquery: plain project_id lookup, no time_updated term.
    const sql = "SELECT id FROM session WHERE project_id = ?"
    const entries = migrations()

    const after = new Database(":memory:")
    migrate(drizzle({ client: after }), entries)
    const afterPlan = explain(after, sql)
    expect(afterPlan).toMatch(/USING (COVERING )?INDEX session_project_(time_updated|time_created_id)_idx/)
    after.close()
  })

  test("V2 session.list without start uses (project_id, time_created, id) without a temp B-tree", () => {
    // Mirrors V2Session.list with project_id and no time_updated filter.
    const sql = "SELECT * FROM session WHERE project_id = ? ORDER BY time_created DESC, id DESC LIMIT 50"
    const entries = migrations()
    const split = entries.findIndex((entry) => entry.name === orderIndexTarget)
    expect(split).toBeGreaterThan(0)
    expect(entries[split].sql).toContain(
      "CREATE INDEX `session_project_time_created_id_idx` ON `session` (`project_id`,`time_created`,`id`)",
    )
    expect(schemaIndexColumns(SessionTable, "session_project_time_created_id_idx")).toEqual([
      "project_id",
      "time_created",
      "id",
    ])

    const before = new Database(":memory:")
    migrate(drizzle({ client: before }), entries.slice(0, split))
    expect(explain(before, sql)).toContain("USE TEMP B-TREE FOR ORDER BY")
    before.close()

    const after = new Database(":memory:")
    migrate(drizzle({ client: after }), entries)
    const afterPlan = explain(after, sql)
    expect(afterPlan).toContain("USING INDEX session_project_time_created_id_idx")
    expect(afterPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY")

    // With a 30-day time_updated window (TUI primary list path), the range index
    // still wins and the sort remains a temp B-tree.
    const windowSql =
      "SELECT * FROM session WHERE project_id = ? AND time_updated >= ? ORDER BY time_created DESC, id DESC LIMIT 50"
    expect(explain(after, windowSql, "proj_1", 0)).toContain("USING INDEX session_project_time_updated_idx")
    after.close()
  })
})
