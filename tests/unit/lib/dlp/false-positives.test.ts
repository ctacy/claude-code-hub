/**
 * False-positive gate (docs/security/outbound-dlp.md section 15.7): the repository's own
 * source contains no real credentials, so every hit here is a false positive that would
 * needlessly rewrite code sent to the model. src/lib/dlp is excluded because its rule
 * tables are made of sample keys and values by design.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, test } from "vitest";
import { createDlpEngine } from "@/lib/dlp";

const engine = createDlpEngine({ hmacKey: new Uint8Array(32), scope: "k" });
const ROOT = process.cwd();

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (relative(ROOT, path).split(sep).join("/") === "src/lib/dlp") continue;
      yield* sourceFiles(path);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      yield path;
    }
  }
}

describe("DLP false-positive gate", () => {
  test("repository source code produces no detections", () => {
    const hits: string[] = [];
    let files = 0;
    for (const file of sourceFiles(join(ROOT, "src"))) {
      files++;
      const text = readFileSync(file, "utf8");
      for (const span of engine.detect(text)) {
        const lineStart = text.lastIndexOf("\n", span.start) + 1;
        const lineEnd = text.indexOf("\n", span.end);
        const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim();
        hits.push(`${relative(ROOT, file)} [${span.type}/${span.detector}] ${line.slice(0, 120)}`);
      }
    }
    expect(files).toBeGreaterThan(500);
    expect(hits).toEqual([]);
  });

  test.each([
    "function signCsrfPayload(payload: string, secret: string): Buffer {",
    "export function isSignedAdminAuthToken(token: string): Promise<boolean> {",
    'execFlags.push("-e", `PGPASSWORD=${env.PGPASSWORD}`);',
    'API_KEY: "x-goog-api-key",',
    "throw new Error(`Failed to refresh token: ${response.statusText}`);",
    "apiKey={state.basic.key}",
    'id={isEdit ? "edit-new-api-access-token" : "new-api-access-token"}',
    "new_api_access_token: trimmedNewApiAccessToken || null,",
    "export function toUser(dbUser: any): User {",
    "host: url.hostname,",
    'const apiKey = headers["x-api-key"]?.trim();',
    "local owner_token = ARGV[1]",
    "// First pass: remove expired entries",
    'credentials: "include",',
    "parsed.password = URL_CREDENTIAL_REDACTION;",
    'if (this.token === "string") {',
    '"api_key": "your-api-key-here",',
    'apiKey: "{env:CCH_API_KEY}",',
    // found on main after #1 and #3 were merged: generic types in signatures
    'function needsSplit(token: Extract<Token, { kind: "quant" }>): boolean {',
    "async function load(secret: Promise<string>): Promise<void> {",
  ])("code is not a credential: %s", (line) => {
    expect(engine.detect(line)).toEqual([]);
  });

  test("passwords containing '<' are still masked", () => {
    expect(engine.detect("DB_PASSWORD=Pa<ss9word").map((span) => span.value)).toEqual([
      "Pa<ss9word",
    ]);
    expect(engine.detect("DB_PASSWORD=Ab<c").map((span) => span.value)).toEqual(["Ab<c"]);
  });
});
