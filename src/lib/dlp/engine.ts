/**
 * DLP engine: detects sensitive values in text segments and replaces them with
 * deterministic placeholders; restores placeholders in model output.
 *
 * A request is masked as a whole (all its text segments together) so that a value
 * recognised in one segment (a .env file read by a tool) is also replaced where it
 * reappears in another (an error message in a later tool result).
 */
import { createCredentialsDetector } from "./detectors/credentials";
import { createDbConnectionDetector } from "./detectors/db-connection";
import { createDictionaryDetector } from "./detectors/dictionary";
import { createKeyValueDetector } from "./detectors/key-value";
import { compileValueRules } from "./detectors/values";
import { collectPropagationValues, propagationSpans, resolveSpans } from "./resolve";
import { createPlaceholderFactory, restorePlaceholders } from "./token";
import type {
  DlpDbConnectionOptions,
  DlpEngineOptions,
  DlpMapping,
  DlpMaskSegmentsResult,
  DlpMaskStats,
  DlpPropagationOptions,
  DlpSpan,
} from "./types";

export const DEFAULT_DB_CONNECTION_OPTIONS: DlpDbConnectionOptions = {
  maskComponents: { password: true, host: true, user: true, dbname: true },
  commonUsers: ["root", "admin", "postgres", "sa", "mysql", "user", "test", "default", "guest"],
  placeholderValues: [
    "password",
    "passwd",
    "pass",
    "pwd",
    "secret",
    "changeme",
    "your_password",
    "your-password",
    "user",
    "username",
    "db",
    "dbname",
    "database",
    "db_name",
    "host",
    "hostname",
    "example",
    "token",
    "apikey",
    "api_key",
    "api-key",
    "key",
  ],
  hostAllowlist: [],
  extraKeyPrefixes: [],
  extraSchemes: [],
  anchorWindowLines: 6,
};

export const DEFAULT_PROPAGATION_OPTIONS: DlpPropagationOptions = {
  secretMinLength: 8,
  secretMinClasses: 2,
  userMinLength: 6,
  maxValues: 256,
};

export type DlpEngineInput = Pick<DlpEngineOptions, "hmacKey" | "scope"> &
  Partial<Omit<DlpEngineOptions, "hmacKey" | "scope" | "db" | "propagation">> & {
    db?: Partial<DlpDbConnectionOptions>;
    propagation?: Partial<DlpPropagationOptions>;
  };

export function resolveDlpEngineOptions(input: DlpEngineInput): DlpEngineOptions {
  return {
    hmacKey: input.hmacKey,
    scope: input.scope,
    placeholderPrefix: input.placeholderPrefix ?? "DLP",
    packs: { credentials: true, dbConnection: true, ...input.packs },
    db: {
      ...DEFAULT_DB_CONNECTION_OPTIONS,
      ...input.db,
      maskComponents: {
        ...DEFAULT_DB_CONNECTION_OPTIONS.maskComponents,
        ...input.db?.maskComponents,
      },
    },
    propagation: { ...DEFAULT_PROPAGATION_OPTIONS, ...input.propagation },
    dictionary: input.dictionary ?? [],
  };
}

interface Detector {
  id: string;
  detect(text: string, sink: (span: DlpSpan | null) => void): void;
}

/** Segments shorter than this cannot contain any detectable value. */
const MIN_SEGMENT_LENGTH = 4;

export interface DlpEngine {
  readonly options: DlpEngineOptions;
  /** Detects spans in one text (overlaps resolved, no propagation). Exposed for tests and the test console. */
  detect(text: string): DlpSpan[];
  /** Masks all segments of one request together; the mapping is request-scoped. */
  maskSegments(segments: readonly string[]): DlpMaskSegmentsResult;
  /** Replaces this request's placeholders in model output. */
  restore(text: string, mapping: DlpMapping): string;
}

export function createDlpEngine(input: DlpEngineInput): DlpEngine {
  const options = resolveDlpEngineOptions(input);
  const rules = compileValueRules(options.db);
  const { credentials, dbConnection } = options.packs;

  const detectors: Detector[] = [];
  if (credentials) detectors.push(createCredentialsDetector());
  if (credentials || dbConnection) {
    detectors.push(
      createDbConnectionDetector({ credentials, dbConnection, rules, db: options.db })
    );
    detectors.push(createKeyValueDetector({ credentials, dbConnection, rules, db: options.db }));
  }
  if (options.dictionary.length > 0) detectors.push(createDictionaryDetector(options.dictionary));

  const detect = (text: string): DlpSpan[] => {
    if (text.length < MIN_SEGMENT_LENGTH) return [];
    const spans: DlpSpan[] = [];
    const sink = (span: DlpSpan | null) => {
      if (span && span.end > span.start) spans.push(span);
    };
    for (const detector of detectors) detector.detect(text, sink);
    return resolveSpans(spans, text.length);
  };

  return {
    options,
    detect,
    maskSegments(segments) {
      const mapping: DlpMapping = new Map();
      const stats: DlpMaskStats = {
        counts: {},
        detectors: {},
        maskedSegments: 0,
        propagationTruncated: false,
      };
      const structural = segments.map(detect);
      const propagation = collectPropagationValues(structural.flat(), options.propagation);
      stats.propagationTruncated = propagation.truncated;

      const placeholders = createPlaceholderFactory(
        options.hmacKey,
        options.scope,
        options.placeholderPrefix,
        mapping
      );

      const masked = segments.map((text, index) => {
        let spans = structural[index];
        if (propagation.values.size > 0 && text.length >= MIN_SEGMENT_LENGTH) {
          const extra = propagationSpans(text, propagation.values);
          if (extra.length > 0) spans = resolveSpans([...spans, ...extra], text.length);
        }
        if (spans.length === 0) return text;

        stats.maskedSegments++;
        const parts: string[] = [];
        let previous = 0;
        for (const span of spans) {
          parts.push(
            text.slice(previous, span.start),
            placeholders.placeholderFor(span.type, span.value)
          );
          previous = span.end;
          stats.counts[span.type] = (stats.counts[span.type] ?? 0) + 1;
          stats.detectors[span.detector] = (stats.detectors[span.detector] ?? 0) + 1;
        }
        parts.push(text.slice(previous));
        return parts.join("");
      });

      return { segments: masked, mapping, stats };
    },
    restore(text, mapping) {
      return restorePlaceholders(text, mapping, options.placeholderPrefix);
    },
  };
}
