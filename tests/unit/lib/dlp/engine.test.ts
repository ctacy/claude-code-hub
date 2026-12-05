import { describe, expect, test } from "vitest";
import { createDlpEngine, deriveDlpKeys, restorePlaceholders } from "@/lib/dlp";
import { createPlaceholderFactory, placeholderDigest } from "@/lib/dlp/token";

const KEY = new Uint8Array(32).fill(9);

describe("placeholders", () => {
  test("are deterministic per value and scoped per tenant", () => {
    const a = createDlpEngine({ hmacKey: KEY, scope: "key-1" });
    const b = createDlpEngine({ hmacKey: KEY, scope: "key-2" });
    const text = "DB_PASSWORD=Xk9#mQ2$vL";

    const first = a.maskSegments([text]).segments[0];
    expect(a.maskSegments([text]).segments[0]).toBe(first);
    expect(b.maskSegments([text]).segments[0]).not.toBe(first);
    expect(first).toMatch(/^DB_PASSWORD=DLP_SECRET_[0-9a-f]{8}$/);
  });

  test("a collision inside one request extends the later placeholder", () => {
    const mapping = new Map<string, string>();
    const digest = placeholderDigest(KEY, "s", "SECRET", "second");
    mapping.set(`DLP_SECRET_${digest.slice(0, 8)}`, "first");
    const factory = createPlaceholderFactory(KEY, "s", "DLP", mapping);

    const placeholder = factory.placeholderFor("SECRET", "second");
    expect(placeholder).toBe(`DLP_SECRET_${digest.slice(0, 12)}`);
    expect(restorePlaceholders(`x ${placeholder} y`, mapping, "DLP")).toBe("x second y");
  });

  test("restore leaves unknown placeholders alone and tolerates trailing hex", () => {
    const engine = createDlpEngine({ hmacKey: KEY, scope: "s" });
    const { segments, mapping } = engine.maskSegments(["DB_PASSWORD=Xk9#mQ2$vL"]);
    const placeholder = segments[0].slice("DB_PASSWORD=".length);

    expect(engine.restore(`${placeholder}beef`, mapping)).toBe("Xk9#mQ2$vLbeef");
    expect(engine.restore("DLP_SECRET_0123abcd", mapping)).toBe("DLP_SECRET_0123abcd");
    expect(engine.restore(`another tenant: ${placeholder}`, new Map())).toBe(
      `another tenant: ${placeholder}`
    );
  });

  test("deriveDlpKeys expands a 32-byte master key into independent keys", () => {
    const keys = deriveDlpKeys(Buffer.alloc(32, 1).toString("base64"));
    expect(keys.hmacKey).toHaveLength(32);
    expect(keys.vaultKey).toHaveLength(32);
    expect(Buffer.from(keys.hmacKey).equals(Buffer.from(keys.vaultKey))).toBe(false);
    expect(() => deriveDlpKeys(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
  });
});

describe("engine", () => {
  test("propagates strong values across segments of one request", () => {
    const engine = createDlpEngine({ hmacKey: KEY, scope: "s" });
    const result = engine.maskSegments([
      "DB_HOST=10.20.30.40",
      'connection to server at "10.20.30.40" failed',
    ]);
    const placeholder = result.segments[0].slice("DB_HOST=".length);
    expect(result.segments[1]).toBe(`connection to server at "${placeholder}" failed`);
    expect(result.stats.counts).toEqual({ DBHOST: 2 });
    expect(result.stats.maskedSegments).toBe(2);
  });

  test("caps propagated values to keep the scan linear", () => {
    const engine = createDlpEngine({ hmacKey: KEY, scope: "s", propagation: { maxValues: 2 } });
    const text = ["10.0.0.11", "10.0.0.12", "10.0.0.13"].map((ip) => `DB_HOST=${ip}`).join("\n");
    expect(engine.maskSegments([text]).stats.propagationTruncated).toBe(true);
  });

  test("dictionary terms are masked case-insensitively, longest first", () => {
    const engine = createDlpEngine({
      hmacKey: KEY,
      scope: "s",
      dictionary: ["Project Falcon", "falcon", "  "],
    });
    const spans = engine.detect("The project falcon rollout; falcon owners");
    expect(spans.map((span) => [span.type, span.value])).toEqual([
      ["CUSTOM", "project falcon"],
      ["CUSTOM", "falcon"],
    ]);
  });

  test("component switches turn off individual database parts", () => {
    const engine = createDlpEngine({
      hmacKey: KEY,
      scope: "s",
      db: { maskComponents: { password: true, host: true, user: true, dbname: false } },
    });
    const values = engine
      .detect("postgres://svc_user:S3cret!pw@db.internal.corp:5432/billing")
      .map((span) => span.type);
    expect(values).toEqual(["DBUSER", "SECRET", "DBHOST"]);
  });

  test("organisation key prefixes and host allowlist", () => {
    const engine = createDlpEngine({
      hmacKey: KEY,
      scope: "s",
      db: { extraKeyPrefixes: ["ACME_PG"], hostAllowlist: ["docs.internal.corp"] },
    });
    expect(engine.detect("ACME_PG_HOST=pg1.acme.corp").map((span) => span.value)).toEqual([
      "pg1.acme.corp",
    ]);
    expect(engine.detect("DB_HOST=docs.internal.corp")).toEqual([]);
  });

  test("custom placeholder prefix round-trips", () => {
    const engine = createDlpEngine({ hmacKey: KEY, scope: "s", placeholderPrefix: "MASK" });
    const result = engine.maskSegments(["DB_PASSWORD=Xk9#mQ2$vL"]);
    expect(result.segments[0]).toMatch(/^DB_PASSWORD=MASK_SECRET_[0-9a-f]{8}$/);
    expect(engine.restore(result.segments[0], result.mapping)).toBe("DB_PASSWORD=Xk9#mQ2$vL");
  });

  test("short and empty segments pass through untouched", () => {
    const engine = createDlpEngine({ hmacKey: KEY, scope: "s" });
    expect(engine.maskSegments(["", "abc"]).segments).toEqual(["", "abc"]);
  });
});
