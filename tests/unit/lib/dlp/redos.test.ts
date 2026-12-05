/**
 * DLP scans every request, so a detector that can be driven super-linear is itself a
 * denial-of-service hole. Each input targets one detector's worst case; quadratic
 * behaviour on these sizes takes seconds to minutes, linear behaviour milliseconds.
 */
import { describe, expect, test } from "vitest";
import { createDlpEngine } from "@/lib/dlp";

const engine = createDlpEngine({
  hmacKey: new Uint8Array(32),
  scope: "k",
  dictionary: ["falcon", "project falcon"],
});

const BUDGET_MS = 1500;

const adversarial: Array<[string, string]> = [
  ["URI markers without whitespace", "a://".repeat(100_000)],
  ["URI with huge userinfo", `postgres://${"u".repeat(200_000)}`],
  ["ADO-like pairs on one line", "server=x;".repeat(50_000)],
  ["repeated ENGINE next to a key", `${"ENGINE".repeat(80_000)}\nhost=db.x.corp`],
  ["libpq keys", "host=x ".repeat(60_000)],
  ["secret keys with separators", "pwd=x;".repeat(80_000)],
  ["identifier run without '='", `${"a".repeat(400_000)}:`],
  ["openai prefix with long tail", `sk-${"a".repeat(400_000)}`],
  ["PEM headers without footer", "-----BEGIN PRIVATE KEY-----\n".repeat(15_000)],
  ["bearer repeated", "bearer ".repeat(60_000)],
  ["CLI tool names", "psql -h ".repeat(50_000)],
  ["SQL password openings", "PASSWORD '".repeat(50_000)],
  ["k8s name lines", "- name: DB_PASSWORD\n".repeat(30_000)],
  ["dictionary near misses", "falco ".repeat(80_000)],
];

describe("DLP detectors stay linear on adversarial input", () => {
  test.each(adversarial)("%s", (_label, input) => {
    const start = performance.now();
    engine.maskSegments([input]);
    expect(performance.now() - start).toBeLessThan(BUDGET_MS);
  });

  test("thousands of distinct strong values are capped for propagation", () => {
    const lines = Array.from(
      { length: 5000 },
      (_, i) => `DB_HOST=10.${(i >> 8) & 255}.${i & 255}.7`
    ).join("\n");
    const start = performance.now();
    const result = engine.maskSegments([lines, lines]);
    expect(performance.now() - start).toBeLessThan(BUDGET_MS);
    expect(result.stats.propagationTruncated).toBe(true);
  });
});
