import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import {
  applyMigrationCatchUp,
  catchUpSkippedMigrations,
  type JournalMigration,
  type MigrationCatchUpExecutor,
  planMigrationCatchUp,
  readJournalMigrations,
  type RecordedMigration,
} from "@/lib/migrations/catch-up";

function entry(tag: string, folderMillis: number, sql: string[] = [`-- ${tag}`]): JournalMigration {
  return { tag, hash: `hash-${tag}`, folderMillis, sql };
}

function recordedAs(...migrations: JournalMigration[]): RecordedMigration[] {
  return migrations.map((migration) => ({
    hash: migration.hash,
    createdAt: migration.folderMillis,
  }));
}

// Fork layout: upstream entries (idx < 10000) first, then fork entries with older `when`.
const u0124 = entry("0124_upstream", 2000);
const f10000 = entry("10000_fork", 1000);
const f10007 = entry("10007_fork", 3000);
const u0125 = entry("0125_upstream_synced_late", 2500);

describe("planMigrationCatchUp", () => {
  test("empty migrations table: Drizzle applies everything itself", () => {
    const plan = planMigrationCatchUp([u0124, u0125, f10000, f10007], [], null);
    expect(plan).toEqual({ skipped: [], apply: [] });
  });

  test("everything recorded: nothing to do", () => {
    const all = [u0124, u0125, f10000, f10007];
    expect(planMigrationCatchUp(all, recordedAs(...all), 3000)).toEqual({ skipped: [], apply: [] });
  });

  test("new entries newer than the recorded maximum are left to Drizzle", () => {
    const f10008 = entry("10008_fork", 4000);
    const plan = planMigrationCatchUp(
      [u0124, f10000, f10007, f10008],
      recordedAs(u0124, f10000, f10007),
      3000
    );
    expect(plan).toEqual({ skipped: [], apply: [] });
  });

  test("an upstream entry older than the newest applied fork entry is caught up", () => {
    const plan = planMigrationCatchUp(
      [u0124, u0125, f10000, f10007],
      recordedAs(u0124, f10000, f10007),
      3000
    );
    expect(plan.skipped.map((m) => m.tag)).toEqual(["0125_upstream_synced_late"]);
    expect(plan.apply.map((m) => m.tag)).toEqual(["0125_upstream_synced_late"]);
  });

  test("an entry whose when equals a recorded created_at counts as recorded", () => {
    const sameMillis = entry("0125_same_millis", 3000);
    const plan = planMigrationCatchUp(
      [u0124, sameMillis, f10000, f10007],
      [...recordedAs(u0124, f10000), { hash: f10007.hash, createdAt: 3000 }],
      3000
    );
    // Journal `when` values are unique, so a row carrying 3000 can only be this entry's.
    expect(plan.apply).toEqual([]);
  });

  test("when catching up, every unrecorded entry is applied in journal order", () => {
    // u0126 is newer than the threshold (Drizzle alone would run it) but precedes the
    // skipped fork entry in the journal; both must run in journal order.
    const u0126 = entry("0126_upstream", 5000);
    const f10008 = entry("10008_fork_from_old_branch", 2800);
    const plan = planMigrationCatchUp(
      [u0124, u0126, f10000, f10007, f10008],
      recordedAs(u0124, f10000, f10007),
      3000
    );
    expect(plan.skipped.map((m) => m.tag)).toEqual(["10008_fork_from_old_branch"]);
    expect(plan.apply.map((m) => m.tag)).toEqual(["0126_upstream", "10008_fork_from_old_branch"]);
  });

  test("an applied entry whose SQL was edited later (new hash, same when) is not re-run", () => {
    const edited = { ...f10000, hash: "hash-after-edit" };
    const plan = planMigrationCatchUp(
      [u0124, u0125, edited, f10007],
      recordedAs(u0124, f10000, f10007),
      3000
    );
    expect(plan.apply.map((m) => m.tag)).toEqual(["0125_upstream_synced_late"]);
  });

  test("an applied entry whose when was re-stamped (same hash) is not re-run", () => {
    const restamped = { ...f10000, folderMillis: 1500 };
    const plan = planMigrationCatchUp(
      [u0124, restamped, f10007],
      recordedAs(u0124, f10000, f10007),
      3000
    );
    expect(plan).toEqual({ skipped: [], apply: [] });
  });

  test("rows that are not in the journal and null created_at are ignored", () => {
    const plan = planMigrationCatchUp(
      [u0124, u0125, f10000, f10007],
      [
        ...recordedAs(u0124, f10000, f10007),
        { hash: "orphan", createdAt: 2500.5 },
        { hash: "null-created-at", createdAt: null },
      ],
      3000
    );
    expect(plan.apply.map((m) => m.tag)).toEqual(["0125_upstream_synced_late"]);
  });

  test("mirrors Drizzle when the newest row has a NULL created_at (threshold 0: Drizzle runs all)", () => {
    const plan = planMigrationCatchUp([u0124, u0125], recordedAs(u0124), 0);
    expect(plan).toEqual({ skipped: [], apply: [] });
  });

  test("mirrors Drizzle when created_at is not numeric (NaN: Drizzle runs none)", () => {
    const plan = planMigrationCatchUp([u0124, u0125], recordedAs(u0124), Number.NaN);
    expect(plan.apply.map((m) => m.tag)).toEqual(["0125_upstream_synced_late"]);
  });
});

describe("applyMigrationCatchUp", () => {
  function recordingExecutor() {
    const calls: string[] = [];
    let transactions = 0;
    const executor: MigrationCatchUpExecutor = {
      transaction: async (fn) => {
        transactions++;
        await fn({
          execute: async (statement) => {
            calls.push(`execute:${statement}`);
          },
          record: async (hash, createdAt) => {
            calls.push(`record:${hash}:${createdAt}`);
          },
        });
      },
    };
    return { executor, calls, transactions: () => transactions };
  }

  test("does not open a transaction when there is nothing to apply", async () => {
    const { executor, transactions } = recordingExecutor();
    await applyMigrationCatchUp(executor, { skipped: [], apply: [] });
    expect(transactions()).toBe(0);
  });

  test("runs every statement then records each entry, in order, in one transaction", async () => {
    const { executor, calls, transactions } = recordingExecutor();
    const a = entry("a", 10, ["CREATE TABLE a (id int);\n", "\n  ", "CREATE INDEX a_i ON a (id);"]);
    const b = entry("b", 20, ["ALTER TABLE a ADD COLUMN b int;"]);
    await applyMigrationCatchUp(executor, { skipped: [a], apply: [a, b] });
    expect(transactions()).toBe(1);
    expect(calls).toEqual([
      "execute:CREATE TABLE a (id int);\n",
      "execute:CREATE INDEX a_i ON a (id);",
      "record:hash-a:10",
      "execute:ALTER TABLE a ADD COLUMN b int;",
      "record:hash-b:20",
    ]);
  });

  test("propagates a failing statement so the transaction rolls back", async () => {
    const record = vi.fn();
    const executor: MigrationCatchUpExecutor = {
      transaction: (fn) =>
        fn({
          execute: async () => {
            throw new Error("relation already exists");
          },
          record,
        }),
    };
    const a = entry("a", 10, ["CREATE TABLE a (id int);"]);
    await expect(applyMigrationCatchUp(executor, { skipped: [a], apply: [a] })).rejects.toThrow(
      "relation already exists"
    );
    expect(record).not.toHaveBeenCalled();
  });
});

describe("readJournalMigrations", () => {
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  test("returns entries in journal order with tags, Drizzle hashes and breakpoint splits", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "catch-up-journal-"));
    folders.push(folder);
    mkdirSync(path.join(folder, "meta"));
    const files = {
      "0124_a":
        'CREATE TABLE "a" (id int);\n--> statement-breakpoint\nCREATE INDEX "a_i" ON "a" (id);',
      "10000_b": 'CREATE TABLE "b" (id int);',
    };
    for (const [tag, sql] of Object.entries(files)) {
      writeFileSync(path.join(folder, `${tag}.sql`), sql);
    }
    writeFileSync(
      path.join(folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          { idx: 124, version: "7", when: 2000, tag: "0124_a", breakpoints: true },
          { idx: 10000, version: "7", when: 1000, tag: "10000_b", breakpoints: true },
        ],
      })
    );

    const migrations = readJournalMigrations(folder);
    expect(migrations.map((m) => [m.tag, m.folderMillis])).toEqual([
      ["0124_a", 2000],
      ["10000_b", 1000],
    ]);
    expect(migrations[0].sql).toHaveLength(2);
    expect(migrations[0].hash).toBe(createHash("sha256").update(files["0124_a"]).digest("hex"));
  });

  test("reads the repository journal with every tag aligned", () => {
    const folder = path.join(process.cwd(), "drizzle");
    const journal = JSON.parse(
      readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")
    ) as {
      entries: Array<{ tag: string; when: number }>;
    };
    const migrations = readJournalMigrations(folder);
    expect(migrations.map((m) => [m.tag, m.folderMillis])).toEqual(
      journal.entries.map((e) => [e.tag, e.when])
    );
    // A database that applied the whole journal needs no catch-up.
    const recorded = migrations.map((m) => ({ hash: m.hash, createdAt: m.folderMillis }));
    const max = Math.max(...migrations.map((m) => m.folderMillis));
    expect(planMigrationCatchUp(migrations, recorded, max).apply).toEqual([]);
  });
});

describe("catchUpSkippedMigrations", () => {
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  /** Journal: 0124 (2000), 0125 (2500, synced late), 10000 (1000), 10007 (3000). */
  function writeForkJournal(): { folder: string; hashes: Record<string, string> } {
    const folder = mkdtempSync(path.join(tmpdir(), "catch-up-run-"));
    folders.push(folder);
    mkdirSync(path.join(folder, "meta"));
    const entries = [
      { idx: 124, when: 2000, tag: "0124_a" },
      { idx: 125, when: 2500, tag: "0125_late" },
      { idx: 10000, when: 1000, tag: "10000_f" },
      { idx: 10007, when: 3000, tag: "10007_g" },
    ];
    const hashes: Record<string, string> = {};
    for (const { tag } of entries) {
      const sql = `CREATE TABLE "${tag}" (id int);\n--> statement-breakpoint\nSELECT 1;`;
      writeFileSync(path.join(folder, `${tag}.sql`), sql);
      hashes[tag] = createHash("sha256").update(sql).digest("hex");
    }
    writeFileSync(
      path.join(folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: entries.map((e) => ({ ...e, version: "7", breakpoints: true })),
      })
    );
    return { folder, hashes };
  }

  /** Minimal stand-in for a postgres.js client: identifiers, tagged queries, begin, unsafe. */
  function fakeClient(rows: Array<{ hash: string; created_at: string | null }>) {
    const executed: string[] = [];
    const inserted: unknown[][] = [];
    let transactions = 0;
    const render = (value: unknown) =>
      typeof value === "object" && value !== null && "identifier" in value
        ? `"${(value as { identifier: string }).identifier}"`
        : "$";
    const sql = ((first: unknown, ...values: unknown[]) => {
      if (typeof first === "string") return { identifier: first };
      const strings = first as TemplateStringsArray;
      const text = strings
        .map((part, i) => part + (i < values.length ? render(values[i]) : ""))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (text.startsWith("SELECT hash, created_at FROM")) return Promise.resolve(rows);
      if (text.startsWith("SELECT created_at FROM")) {
        const sorted = [...rows].sort((a, b) => {
          if (a.created_at === null) return -1; // NULLS FIRST for DESC, like Postgres
          if (b.created_at === null) return 1;
          return Number(b.created_at) - Number(a.created_at);
        });
        return Promise.resolve(sorted.slice(0, 1).map((row) => ({ created_at: row.created_at })));
      }
      expect(text).toBe(
        'INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES ($, $)'
      );
      inserted.push(values.slice(2));
      return Promise.resolve([]);
    }) as unknown as Parameters<typeof catchUpSkippedMigrations>[0]["client"] & {
      unsafe: (statement: string) => Promise<unknown>;
      begin: (fn: (tx: unknown) => Promise<void>) => Promise<void>;
    };
    sql.unsafe = async (statement: string) => {
      executed.push(statement.trim());
      return [];
    };
    sql.begin = async (fn: (tx: unknown) => Promise<void>) => {
      transactions++;
      await fn(sql);
    };
    return { sql, executed, inserted, transactions: () => transactions };
  }

  test("applies an upstream migration that Drizzle would skip and records it", async () => {
    const { folder, hashes } = writeForkJournal();
    const client = fakeClient([
      { hash: hashes["0124_a"], created_at: "2000" },
      { hash: hashes["10000_f"], created_at: "1000" },
      { hash: hashes["10007_g"], created_at: "3000" },
    ]);
    const onBeforeApply = vi.fn();

    const plan = await catchUpSkippedMigrations({
      client: client.sql,
      migrationsFolder: folder,
      onBeforeApply,
    });

    expect(plan.apply.map((m) => m.tag)).toEqual(["0125_late"]);
    expect(onBeforeApply).toHaveBeenCalledWith(plan);
    expect(client.transactions()).toBe(1);
    expect(client.executed).toEqual(['CREATE TABLE "0125_late" (id int);', "SELECT 1;"]);
    expect(client.inserted).toEqual([[hashes["0125_late"], 2500]]);
  });

  test("does nothing when Drizzle can apply every pending entry itself", async () => {
    const { folder, hashes } = writeForkJournal();
    const client = fakeClient([
      { hash: hashes["0124_a"], created_at: "2000" },
      { hash: hashes["10000_f"], created_at: "1000" },
    ]);
    const onBeforeApply = vi.fn();

    const plan = await catchUpSkippedMigrations({
      client: client.sql,
      migrationsFolder: folder,
      onBeforeApply,
    });

    expect(plan.apply).toEqual([]);
    expect(onBeforeApply).not.toHaveBeenCalled();
    expect(client.transactions()).toBe(0);
  });

  test("an empty migrations table is left entirely to Drizzle", async () => {
    const { folder } = writeForkJournal();
    const client = fakeClient([]);
    const plan = await catchUpSkippedMigrations({ client: client.sql, migrationsFolder: folder });
    expect(plan).toEqual({ skipped: [], apply: [] });
    expect(client.transactions()).toBe(0);
  });
});
