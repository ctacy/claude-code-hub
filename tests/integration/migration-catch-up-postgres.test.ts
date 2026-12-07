/**
 * Reproduces the fork's migration-ordering hazard against real PostgreSQL and real Drizzle:
 * an upstream migration whose `when` is older than an already-applied fork migration is
 * skipped by Drizzle's migrator, and catchUpSkippedMigrations applies it.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { catchUpSkippedMigrations } from "@/lib/migrations/catch-up";

const dsn = process.env.DSN || process.env.DATABASE_URL;

interface Entry {
  idx: number;
  when: number;
  tag: string;
}

describe.skipIf(!dsn)("Migration catch-up PostgreSQL integration", () => {
  let client: ReturnType<typeof postgres>;
  const suffix = randomBytes(6).toString("hex");
  const migrationsSchema = `it_catchup_meta_${suffix}`;
  const dataSchema = `it_catchup_data_${suffix}`;
  const folders: string[] = [];

  /** Writes a migrations folder; each entry creates a table named after its tag. */
  function writeFolder(entries: Entry[], sqlOverride: Record<string, string> = {}): string {
    const folder = mkdtempSync(path.join(tmpdir(), "it-catch-up-"));
    folders.push(folder);
    mkdirSync(path.join(folder, "meta"));
    for (const { tag } of entries) {
      writeFileSync(
        path.join(folder, `${tag}.sql`),
        sqlOverride[tag] ?? `CREATE TABLE "${dataSchema}"."t_${tag}" (id int);`
      );
    }
    writeFileSync(
      path.join(folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: entries.map((entry) => ({ ...entry, version: "7", breakpoints: true })),
      })
    );
    return folder;
  }

  async function tableExists(tag: string): Promise<boolean> {
    const [row] =
      await client`SELECT to_regclass(${`"${dataSchema}"."t_${tag}"`}) IS NOT NULL AS ok`;
    return row?.ok === true;
  }

  async function recordedCount(): Promise<number> {
    const [row] =
      await client`SELECT count(*)::int AS n FROM ${client(migrationsSchema)}.${client("__drizzle_migrations")}`;
    return row?.n as number;
  }

  const u0124: Entry = { idx: 124, when: 2000, tag: "0124_upstream" };
  const u0125: Entry = { idx: 125, when: 2500, tag: "0125_upstream_late" };
  const f10000: Entry = { idx: 10000, when: 1000, tag: "10000_fork" };
  const f10007: Entry = { idx: 10007, when: 3000, tag: "10007_fork" };

  beforeAll(async () => {
    client = postgres(dsn!, { max: 1, onnotice: () => {} });
    await client.unsafe(`CREATE SCHEMA "${dataSchema}"`);
    // Production state before the upstream sync: 0124, 10000 and 10007 applied.
    await migrate(drizzle(client), {
      migrationsFolder: writeFolder([u0124, f10000, f10007]),
      migrationsSchema,
    });
  });

  afterAll(async () => {
    await client?.unsafe(`DROP SCHEMA IF EXISTS "${dataSchema}" CASCADE`);
    await client?.unsafe(`DROP SCHEMA IF EXISTS "${migrationsSchema}" CASCADE`);
    await client?.end();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  test("Drizzle alone silently skips the upstream migration synced after a newer fork one", async () => {
    expect(await recordedCount()).toBe(3);
    await migrate(drizzle(client), {
      migrationsFolder: writeFolder([u0124, u0125, f10000, f10007]),
      migrationsSchema,
    });
    expect(await tableExists(u0125.tag)).toBe(false);
    expect(await recordedCount()).toBe(3);
  });

  test("catch-up applies it once; an edited applied migration is not re-run", async () => {
    // 10000's SQL changed after it was applied (new hash, same `when`); re-running it would
    // fail with "relation already exists".
    const folder = writeFolder([u0124, u0125, f10000, f10007], {
      [f10000.tag]: `-- edited after release\nCREATE TABLE "${dataSchema}"."t_${f10000.tag}" (id int);`,
    });

    const plan = await catchUpSkippedMigrations({
      client,
      migrationsFolder: folder,
      migrationsSchema,
    });
    expect(plan.apply.map((m) => m.tag)).toEqual([u0125.tag]);
    expect(await tableExists(u0125.tag)).toBe(true);
    expect(await recordedCount()).toBe(4);

    // Drizzle afterwards finds nothing newer than the recorded maximum.
    await migrate(drizzle(client), { migrationsFolder: folder, migrationsSchema });
    expect(await recordedCount()).toBe(4);

    // A second start is a no-op.
    const again = await catchUpSkippedMigrations({
      client,
      migrationsFolder: folder,
      migrationsSchema,
    });
    expect(again.apply).toEqual([]);
  });

  test("a failing catch-up rolls back every statement and record", async () => {
    const u0126: Entry = { idx: 126, when: 2600, tag: "0126_upstream_late" };
    const u0127: Entry = { idx: 127, when: 2700, tag: "0127_upstream_broken" };
    const folder = writeFolder([u0124, u0125, u0126, u0127, f10000, f10007], {
      [u0127.tag]: `CREATE TABLE "${dataSchema}"."t_${u0126.tag}" (id int);`,
    });

    await expect(
      catchUpSkippedMigrations({ client, migrationsFolder: folder, migrationsSchema })
    ).rejects.toThrow();
    expect(await tableExists(u0126.tag)).toBe(false);
    expect(await recordedCount()).toBe(4);
  });
});
