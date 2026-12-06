/**
 * Catch-up for journal entries that Drizzle's PG migrator would skip.
 *
 * Drizzle runs a journal entry only when its `when` (folderMillis) is newer than the newest
 * `created_at` already recorded in `drizzle.__drizzle_migrations`; it never checks which
 * entries were actually applied. This fork keeps upstream migrations (idx < 10000) before its
 * own (idx >= 10000) in the journal, so an upstream migration generated before an applied fork
 * migration, but synced later, would be skipped silently and its tables or columns would be
 * missing at runtime.
 *
 * Before Drizzle runs, this step finds the unrecorded entries Drizzle would skip. If there are
 * none it does nothing, and Drizzle behaves exactly as before. Otherwise it applies every
 * unrecorded entry in journal order inside one transaction and records each one, after which
 * Drizzle finds nothing newer than the recorded maximum.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type postgres from "postgres";

export interface JournalMigration {
  tag: string;
  hash: string;
  folderMillis: number;
  sql: string[];
}

export interface RecordedMigration {
  hash: string;
  createdAt: number | null;
}

export interface MigrationCatchUpPlan {
  /** Unrecorded entries Drizzle would skip (folderMillis not newer than the threshold). */
  skipped: JournalMigration[];
  /** Entries to apply now, in journal order; empty when Drizzle can handle everything. */
  apply: JournalMigration[];
}

/** Journal entries with their tags; readMigrationFiles returns them in journal order. */
export function readJournalMigrations(migrationsFolder: string): JournalMigration[] {
  const journal = JSON.parse(
    readFileSync(path.join(migrationsFolder, "meta", "_journal.json"), "utf8")
  ) as { entries: Array<{ tag: string }> };
  const files = readMigrationFiles({ migrationsFolder });
  if (files.length !== journal.entries.length) {
    throw new Error(
      `Journal has ${journal.entries.length} entries but ${files.length} migrations were read`
    );
  }
  return files.map((file, index) => ({
    tag: journal.entries[index].tag,
    hash: file.hash,
    folderMillis: file.folderMillis,
    sql: file.sql,
  }));
}

/**
 * An entry counts as recorded when its hash is recorded, or when a row carries its exact
 * folderMillis: an applied migration whose SQL was edited later has a new hash but the same
 * `when`. Journal `when` values are unique (enforced by scripts/validate-migrations.mjs).
 *
 * `threshold` mirrors Drizzle exactly: Number(created_at) of the first row of
 * `ORDER BY created_at DESC`, or null when the table is empty.
 */
export function planMigrationCatchUp(
  migrations: readonly JournalMigration[],
  recorded: readonly RecordedMigration[],
  threshold: number | null
): MigrationCatchUpPlan {
  const hashes = new Set(recorded.map((row) => row.hash));
  const createdAts = new Set(
    recorded
      .map((row) => row.createdAt)
      .filter((value): value is number => value !== null && Number.isFinite(value))
  );
  const unrecorded = migrations.filter(
    (migration) => !hashes.has(migration.hash) && !createdAts.has(migration.folderMillis)
  );
  // Drizzle applies an entry only when `threshold < folderMillis`; NaN skips everything.
  const skipped =
    threshold === null
      ? []
      : unrecorded.filter((migration) => !(threshold < migration.folderMillis));
  return { skipped, apply: skipped.length > 0 ? unrecorded : [] };
}

export interface MigrationCatchUpTransaction {
  execute(statement: string): Promise<void>;
  record(hash: string, createdAt: number): Promise<void>;
}

export interface MigrationCatchUpExecutor {
  /** Runs `fn` in a single transaction; a thrown error must roll everything back. */
  transaction(fn: (tx: MigrationCatchUpTransaction) => Promise<void>): Promise<void>;
}

/** Applies the plan's entries the way Drizzle does: every statement, then the record row. */
export async function applyMigrationCatchUp(
  executor: MigrationCatchUpExecutor,
  plan: MigrationCatchUpPlan
): Promise<void> {
  if (plan.apply.length === 0) return;
  await executor.transaction(async (tx) => {
    for (const migration of plan.apply) {
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.execute(statement);
      }
      await tx.record(migration.hash, migration.folderMillis);
    }
  });
}

/**
 * Plans and applies the catch-up against `<migrationsSchema>.__drizzle_migrations`. Call it
 * after created_at has been repaired by hash and before Drizzle's migrate(), while holding
 * the migration advisory lock. Returns the plan; `onBeforeApply` runs only when there is work.
 */
export async function catchUpSkippedMigrations(input: {
  client: ReturnType<typeof postgres>;
  migrationsFolder: string;
  migrationsSchema?: string;
  onBeforeApply?: (plan: MigrationCatchUpPlan) => void;
}): Promise<MigrationCatchUpPlan> {
  const { client, migrationsFolder, migrationsSchema = "drizzle", onBeforeApply } = input;
  // Identifiers (not query fragments), so they can be reused in every query and in the transaction.
  const schema = client(migrationsSchema);
  const table = client("__drizzle_migrations");
  const rows = (await client`SELECT hash, created_at FROM ${schema}.${table}`) as unknown as Array<{
    hash: string;
    created_at: string | number | null;
  }>;
  // Same query and conversion as Drizzle's migrator, so the threshold matches its decision.
  const [last] = (await client`
    SELECT created_at FROM ${schema}.${table} ORDER BY created_at DESC LIMIT 1
  `) as unknown as Array<{ created_at: string | number | null }>;

  const plan = planMigrationCatchUp(
    readJournalMigrations(migrationsFolder),
    rows.map((row) => ({
      hash: row.hash,
      createdAt: row.created_at == null ? null : Number(row.created_at),
    })),
    last ? Number(last.created_at) : null
  );
  if (plan.apply.length === 0) return plan;

  onBeforeApply?.(plan);
  await applyMigrationCatchUp(
    {
      transaction: async (fn) => {
        await client.begin(async (tx) => {
          await fn({
            execute: async (statement) => {
              await tx.unsafe(statement);
            },
            record: async (hash, createdAt) => {
              await tx`
                INSERT INTO ${schema}.${table} ("hash", "created_at") VALUES (${hash}, ${createdAt})
              `;
            },
          });
        });
      },
    },
    plan
  );
  return plan;
}
