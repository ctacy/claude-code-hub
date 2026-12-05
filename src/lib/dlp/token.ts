/**
 * Deterministic placeholders: `<PREFIX>_<TYPE>_<hex>`, e.g. `DLP_SECRET_7f3a9c2e`.
 *
 * hex = HMAC-SHA256(key, scope NUL type NUL value), first 8 hex chars. The same
 * value always yields the same placeholder (prompt cache stays valid across turns),
 * HMAC prevents brute-forcing low-entropy values, and the scope keeps tenants apart.
 * A collision inside one request extends the later placeholder to 12 or 16 hex chars.
 */
import { createHmac } from "node:crypto";
import { DLP_ENTITY_TYPES, type DlpEntityType, type DlpMapping } from "./types";

const HEX_LENGTHS = [8, 12, 16] as const;

export function placeholderDigest(
  hmacKey: Uint8Array,
  scope: string,
  type: DlpEntityType,
  value: string
): string {
  return createHmac("sha256", hmacKey).update(`${scope}\u0000${type}\u0000${value}`).digest("hex");
}

export interface PlaceholderFactory {
  /** Returns the placeholder for a value and records it in the mapping. */
  placeholderFor(type: DlpEntityType, value: string): string;
}

export function createPlaceholderFactory(
  hmacKey: Uint8Array,
  scope: string,
  prefix: string,
  mapping: DlpMapping
): PlaceholderFactory {
  const cache = new Map<string, string>();
  return {
    placeholderFor(type, value) {
      const cacheKey = `${type}\u0000${value}`;
      const cached = cache.get(cacheKey);
      if (cached) return cached;

      const digest = placeholderDigest(hmacKey, scope, type, value);
      for (const length of HEX_LENGTHS) {
        const placeholder = `${prefix}_${type}_${digest.slice(0, length)}`;
        const existing = mapping.get(placeholder);
        if (existing === undefined || existing === value) {
          mapping.set(placeholder, value);
          cache.set(cacheKey, placeholder);
          return placeholder;
        }
      }
      // 64 bits of HMAC output colliding inside one request is not a realistic event.
      throw new Error("DLP placeholder collision could not be resolved");
    },
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches placeholder candidates; the hex part is resolved against the mapping. */
export function createPlaceholderPattern(prefix: string): RegExp {
  return new RegExp(
    `${escapeRegExp(prefix)}_(?:${DLP_ENTITY_TYPES.join("|")})_[0-9a-f]{8,16}`,
    "g"
  );
}

/**
 * Replaces known placeholders with their original values. Unknown placeholders
 * (another tenant's, or mangled by the model) are left untouched. Because hex
 * may be followed by literal hex text, the longest prefix present in the mapping wins.
 */
export function restorePlaceholders(text: string, mapping: DlpMapping, prefix: string): string {
  if (mapping.size === 0 || !text.includes(`${prefix}_`)) return text;
  return text.replace(createPlaceholderPattern(prefix), (candidate) => {
    const hexStart = candidate.lastIndexOf("_") + 1;
    for (let i = HEX_LENGTHS.length - 1; i >= 0; i--) {
      const end = hexStart + HEX_LENGTHS[i];
      if (end > candidate.length) continue;
      const value = mapping.get(candidate.slice(0, end));
      if (value !== undefined) return value + candidate.slice(end);
    }
    return candidate;
  });
}
