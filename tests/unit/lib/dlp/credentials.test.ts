/**
 * Credential formats. Fake tokens are assembled at runtime so this file never contains
 * a literal that secret scanners (or GitHub push protection) would flag.
 */
import { describe, expect, test } from "vitest";
import { createDlpEngine } from "@/lib/dlp";

const engine = createDlpEngine({ hmacKey: new Uint8Array(32).fill(3), scope: "k" });

const alnum = (length: number) =>
  Array.from({ length }, (_, i) => "a1B2c3D4e5F6g7H8i9J0"[i % 20]).join("");
const join = (...parts: string[]) => parts.join("");

function maskedValues(text: string): string[] {
  return engine.detect(text).map((span) => span.value);
}

describe("credential token formats", () => {
  const cases: Array<[string, string]> = [
    ["aws access key", join("AKIA", "ABCDEFGHIJ234567")],
    ["github token", join("gh", "p_", alnum(36))],
    ["github fine-grained pat", join("github", "_pat_", alnum(40))],
    ["gitlab token", join("gl", "pat-", alnum(20))],
    ["slack token", join("xo", "xb-", alnum(24))],
    ["anthropic key", join("sk-", "ant-api03-", alnum(40))],
    ["openai project key", join("sk-", "proj-", alnum(40))],
    ["google api key", join("AI", "za", alnum(35))],
    ["stripe key", join("sk", "_live_", alnum(24))],
    ["jwt", join("eyJ", alnum(20), ".eyJ", alnum(30), ".", alnum(43))],
  ];

  test.each(cases)("%s is masked inside prose", (_label, token) => {
    const text = `use ${token} for the call`;
    expect(maskedValues(text)).toEqual([token]);
  });

  test("bearer and basic authorization headers mask only the credential", () => {
    const bearer = alnum(32);
    const basic = Buffer.from("alice:wonderland").toString("base64");
    const text = `curl -H "Authorization: Bearer ${bearer}" -H "Authorization: Basic ${basic}"`;
    expect(maskedValues(text)).toEqual([bearer, basic]);
  });

  test("credentials embedded in non-database URLs", () => {
    const token = alnum(24);
    const text = `git remote add origin https://oauth2:${token}@git.example.org/team/app.git`;
    expect(maskedValues(text)).toEqual([token]);
  });

  test("PEM private keys keep header and footer readable", () => {
    const body = [alnum(64), alnum(64), alnum(20)].join("\n");
    const header = join("-----BEGIN ", "RSA PRIVATE KEY-----");
    const footer = join("-----END ", "RSA PRIVATE KEY-----");
    const text = `${header}\n${body}\n${footer}\n`;

    const result = engine.maskSegments([text]);
    expect(engine.detect(text).map((span) => span.value)).toEqual([body]);
    expect(result.segments[0].startsWith(`${header}\n`)).toBe(true);
    expect(result.segments[0].endsWith(`\n${footer}\n`)).toBe(true);
    expect(engine.restore(result.segments[0], result.mapping)).toBe(text);
  });

  test("PEM private keys inside JSON-escaped strings", () => {
    const body = [alnum(64), alnum(30)].join("\\n");
    const header = join("-----BEGIN ", "PRIVATE KEY-----");
    const footer = join("-----END ", "PRIVATE KEY-----");
    const json = `{"key": "${header}\\n${body}\\n${footer}\\n"}`;
    expect(maskedValues(json)).toEqual([body]);
  });

  test("token-like key/value pairs need a random-looking value", () => {
    const secret = join("tok_", alnum(20));
    expect(maskedValues(`HF_TOKEN=${secret}`)).toEqual([secret]);
    expect(maskedValues(`"apiKey": "${secret}"`)).toEqual([secret]);
    // identifiers, header names and short numbers are code, not credentials
    expect(maskedValues('API_KEY: "x-goog-api-key",')).toEqual([]);
    expect(maskedValues("token: cookieToken,")).toEqual([]);
    expect(maskedValues("const BYTES_PER_TOKEN = 4;")).toEqual([]);
  });

  test("unquoted secrets are never truncated at #, comma or semicolon", () => {
    // Regression: the value used to stop at '#', leaking the tail of the password.
    expect(maskedValues("DB_PASSWORD=Xk9#mQ2$vL")).toEqual(["Xk9#mQ2$vL"]);
    expect(maskedValues("DB_PASSWORD=ab,cd;ef # trailing comment")).toEqual(["ab,cd;ef"]);
    expect(maskedValues("{ password: s3cr3t!x, user: app }")).toEqual(["s3cr3t!x"]);
  });

  test("an extended secret does not hide other pairs outside its range", () => {
    // the quoted pair precedes the extended one on the same line
    expect(maskedValues('"password": "Qu0ted!pw", DB_PASS=ab,cd')).toEqual(["Qu0ted!pw", "ab,cd"]);
    // a k8s env entry earlier in the text than a later extended secret
    const text = ["- name: DB_PASSWORD", "  value: K8sS3cret!", "DB_PASS=ab,cd"].join("\n");
    expect(maskedValues(text)).toEqual(["K8sS3cret!", "ab,cd"]);
  });

  test("near misses are left alone", () => {
    expect(maskedValues("pip install scikit-learn sk-learn")).toEqual([]);
    expect(maskedValues("a bearer token is required")).toEqual([]);
    expect(maskedValues("AKIA is the prefix of AWS access keys")).toEqual([]);
  });

  test("credentials pack can be disabled independently", () => {
    const dbOnly = createDlpEngine({
      hmacKey: new Uint8Array(32),
      scope: "k",
      packs: { credentials: false, dbConnection: true },
    });
    const token = join("gh", "p_", alnum(36));
    expect(dbOnly.detect(`token ${token}`)).toEqual([]);
    expect(dbOnly.detect("DB_PASSWORD=Xk9#mQ2$vL").map((span) => span.value)).toEqual([
      "Xk9#mQ2$vL",
    ]);
  });
});
