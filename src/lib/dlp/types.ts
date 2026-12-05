/**
 * Shared types for the outbound DLP engine (docs/security/outbound-dlp.md).
 */

/** Placeholder entity types. Coarse on purpose: the model only needs the role of a value. */
export type DlpEntityType = "SECRET" | "DBHOST" | "DBUSER" | "DBNAME" | "CUSTOM";

export const DLP_ENTITY_TYPES: readonly DlpEntityType[] = [
  "SECRET",
  "DBHOST",
  "DBUSER",
  "DBNAME",
  "CUSTOM",
];

/** A detected sensitive range inside one text segment. */
export interface DlpSpan {
  start: number;
  end: number;
  type: DlpEntityType;
  /** Higher wins when spans overlap (structured detectors outrank generic ones). */
  priority: number;
  /** Detector id, for audit counts. Never the matched value. */
  detector: string;
  /** The exact substring that will be replaced. */
  value: string;
}

export type DlpSpanSink = (span: DlpSpan | null) => void;

/** Client request formats; mirrors the proxy's EndpointClientFormat without importing app code. */
export type DlpRequestFormat = "claude" | "openai" | "response" | "gemini" | "gemini-cli";

export interface DlpDbConnectionOptions {
  /** Per-component switches. Disabling `password` is possible but not recommended. */
  maskComponents: { password: boolean; host: boolean; user: boolean; dbname: boolean };
  /** Default accounts that are not worth masking (root, postgres, ...). */
  commonUsers: string[];
  /** Documentation placeholder values that must stay readable. */
  placeholderValues: string[];
  /** Hosts that are never masked (exact, case-insensitive). */
  hostAllowlist: string[];
  /** Organisation-specific env/config key prefixes, e.g. "ACME_PG". Treated as literals. */
  extraKeyPrefixes: string[];
  /** Additional URI schemes treated as database connection strings. */
  extraSchemes: string[];
  /** Lines around a DB anchor within which plain keys (host, user, NAME) count. */
  anchorWindowLines: number;
}

export interface DlpPropagationOptions {
  secretMinLength: number;
  secretMinClasses: number;
  userMinLength: number;
  /** Upper bound on distinct propagated values per request (keeps cost linear). */
  maxValues: number;
}

export interface DlpEngineOptions {
  /** HMAC key for placeholder derivation (see keys.ts). */
  hmacKey: Uint8Array;
  /** Tenant scope mixed into every placeholder, normally the API key id. */
  scope: string;
  placeholderPrefix: string;
  packs: { credentials: boolean; dbConnection: boolean };
  db: DlpDbConnectionOptions;
  propagation: DlpPropagationOptions;
  /** Custom literal terms (case-insensitive), masked as CUSTOM. */
  dictionary: string[];
}

/** Placeholder -> original value for one request. Never logged or persisted in clear text. */
export type DlpMapping = Map<string, string>;

export interface DlpMaskStats {
  /** Replaced spans per entity type. */
  counts: Partial<Record<DlpEntityType, number>>;
  /** Replaced spans per detector id. */
  detectors: Record<string, number>;
  /** Number of text segments that changed. */
  maskedSegments: number;
  /** True when more strong values were found than propagation.maxValues allows. */
  propagationTruncated: boolean;
}

export interface DlpMaskSegmentsResult {
  segments: string[];
  mapping: DlpMapping;
  stats: DlpMaskStats;
}
