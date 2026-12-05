/**
 * Turns a raw value range into a span, applying the exclusions that keep code
 * and documentation readable (templates, code references, placeholders, loopback
 * hosts, default accounts). Each rule here exists because the prototype masked
 * something it should not have (docs/security/outbound-dlp.md appendix A.3).
 */
import type { DlpDbConnectionOptions, DlpEntityType, DlpSpan } from "../types";

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LOOPBACK =
  /^(?:localhost|127(?:\.\d{1,3}){3}|::1|\[::1\]|0\.0\.0\.0|host\.docker\.internal)$/i;

/** Values that are type names or literals in code, never real secrets. */
const CODE_LITERALS = new Set([
  "string",
  "number",
  "boolean",
  "bool",
  "int",
  "str",
  "object",
  "any",
  "unknown",
  "never",
  "undefined",
  "null",
  "nil",
  "none",
  "true",
  "false",
  "required",
  "optional",
]);

export function isIpv4(value: string): boolean {
  return IPV4.test(value);
}

function isTemplateReference(value: string): boolean {
  return (
    /^\$\{[^{}]*\}$/.test(value) ||
    /^\$[A-Za-z_]\w*$/.test(value) ||
    /^\{\{[\s\S]*\}\}$/.test(value) ||
    /^\{[A-Za-z_][\w.:-]*\}$/.test(value) ||
    /^<[^<>]*>/.test(value) ||
    /^%\([^)]*\)s$/.test(value) ||
    /^\*+$/.test(value) ||
    /^x{3,}$/i.test(value)
  );
}

/** Documentation stand-ins: your-api-key-here, example-token, changeme, ... */
const PLACEHOLDER_SHAPE =
  /^(?:your|my)[-_ ]|^(?:example|sample|dummy|placeholder|changeme|replace[-_ ]?me|todo|redacted)(?:\b|_)|xxx|\*{3}|[-_ ]here$/i;

/** process.env.DB_PASSWORD, settings.DB_PASS, os.getenv(...), ARGV[1], ... */
function isCodeReference(value: string): boolean {
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]*\])+$/.test(value) || value.includes("(");
}

/** Objects whose members are code, not configuration: `host: url.hostname`. */
const CODE_OBJECTS = new Set([
  "url",
  "this",
  "self",
  "config",
  "cfg",
  "env",
  "process",
  "options",
  "opts",
  "settings",
  "params",
  "req",
  "request",
  "args",
  "ctx",
  "conn",
  "connection",
  "parsed",
  "data",
  "result",
  "row",
  "item",
  "obj",
]);

/** Heuristics that only apply to values taken from `key = value` / `key: value` text. */
function looksLikeCode(value: string, quoted: boolean): boolean {
  // `token === "x"` leaves "==" as the value; `a ?? b`, `x => y` are expressions.
  if (/^[^\w]+$/.test(value)) return true;
  if (/\|\||&&|=>|==|!=|\?\.|\?\?/.test(value)) return true;
  if (quoted) return false;
  if (/^[A-Za-z_$][\w$]*\[/.test(value)) return true;
  // TypeScript generics in signatures: `token: Extract<Token, ...>`, `secret: Promise<string>`.
  // PascalCase type name + '<' and no digits; real passwords with '<' almost always have digits.
  if (/^[A-Z][A-Za-z]{2,}(?:\.[A-Z][A-Za-z]*)*</.test(value) && !/\d/.test(value)) return true;
  // UPPER_SNAKE constants: parsed.password = URL_CREDENTIAL_REDACTION
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return true;
  const member = /^([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)+$/.exec(value);
  // dbConfig.host / url.hostname are code; pg.internal.corp is a host name.
  return Boolean(member && (/[A-Z$]/.test(value) || CODE_OBJECTS.has(member[1])));
}

/**
 * Token-like values are long and contain a digit or a symbol. Letters joined by
 * - _ . (x-goog-api-key, trimmedNewApiAccessToken) are identifiers, not tokens.
 */
function looksLikeToken(value: string): boolean {
  return value.length >= 8 && /\d|[^A-Za-z0-9_.-]/.test(value);
}

export interface ValueRules {
  db: DlpDbConnectionOptions;
  placeholderValues: Set<string>;
  commonUsers: Set<string>;
  hostAllowlist: Set<string>;
}

export function compileValueRules(db: DlpDbConnectionOptions): ValueRules {
  const lower = (values: string[]) => new Set(values.map((value) => value.toLowerCase()));
  return {
    db,
    placeholderValues: lower(db.placeholderValues),
    commonUsers: lower(db.commonUsers),
    hostAllowlist: lower(db.hostAllowlist),
  };
}

export interface ValueSpanInput {
  start: number;
  end: number;
  type: DlpEntityType;
  priority: number;
  detector: string;
  /** The key the value was assigned to, when known; `apiKey: apiKey` is code, not a secret. */
  key?: string;
  /** True when the span comes from a database-connection context (component switches apply). */
  dbComponent?: boolean;
  /** Value came from free-form `key = value` text; enables the code heuristics. */
  fromKeyValue?: boolean;
  /** The value was written inside quotes. */
  quoted?: boolean;
  /** The key names a token/api key rather than a password; values must look random. */
  tokenKey?: boolean;
}

const COMPONENT_BY_TYPE: Partial<
  Record<DlpEntityType, keyof DlpDbConnectionOptions["maskComponents"]>
> = {
  SECRET: "password",
  DBHOST: "host",
  DBUSER: "user",
  DBNAME: "dbname",
};

export function buildValueSpan(
  rules: ValueRules,
  text: string,
  input: ValueSpanInput
): DlpSpan | null {
  if (input.dbComponent) {
    const component = COMPONENT_BY_TYPE[input.type];
    if (component && !rules.db.maskComponents[component]) return null;
  }

  let start = input.start;
  let end = input.end;
  const raw = text.slice(start, end);
  if (
    raw.length >= 2 &&
    ((raw[0] === '"' && raw.at(-1) === '"') ||
      (raw[0] === "'" && raw.at(-1) === "'") ||
      (raw[0] === "{" && raw.at(-1) === "}" && !raw.startsWith("{{") && !raw.startsWith("${")))
  ) {
    start++;
    end--;
  }

  let value = text.slice(start, end);
  // ${VAR:-default}: only the literal default can be sensitive.
  const withDefault = /^\$\{[A-Za-z_]\w*:?-(.*)\}$/.exec(value);
  if (withDefault) {
    const fallback = withDefault[1];
    start = end - 1 - fallback.length;
    end = start + fallback.length;
    value = fallback;
  }

  const lowerValue = value.toLowerCase();
  if (!value || isTemplateReference(value) || rules.placeholderValues.has(lowerValue)) return null;
  if (CODE_LITERALS.has(lowerValue) || PLACEHOLDER_SHAPE.test(value)) return null;
  if (input.fromKeyValue && looksLikeCode(value, Boolean(input.quoted))) return null;
  if (input.tokenKey && !looksLikeToken(value)) return null;
  if (input.type === "SECRET" && value.length < 3) return null;
  if (
    input.key &&
    lowerValue.replace(/[._-]/g, "") === input.key.toLowerCase().replace(/[._-]/g, "")
  ) {
    return null;
  }
  if (input.type === "SECRET" && isCodeReference(value)) return null;
  if (input.type === "DBUSER" && rules.commonUsers.has(lowerValue)) return null;

  if (input.type === "DBHOST") {
    const transportPrefix = /^(?:tcp|np|lpc):/i.exec(value);
    if (transportPrefix) {
      start += transportPrefix[0].length;
      value = value.slice(transportPrefix[0].length);
    }
    const portOrInstance = /[,\\].*$/.exec(value);
    if (portOrInstance) {
      end -= portOrInstance[0].length;
      value = value.slice(0, portOrInstance.index);
    }
    if (!value || LOOPBACK.test(value) || rules.hostAllowlist.has(value.toLowerCase())) return null;
    // Single-label names are docker/k8s service names (redis, postgres), not topology secrets.
    if (!IPV4.test(value) && !value.includes(".") && !value.includes(":")) return null;
  }

  if (input.type === "DBNAME" && (value.length < 2 || /^\d+$/.test(value))) return null;

  return {
    start,
    end,
    type: input.type,
    priority: input.priority,
    detector: input.detector,
    value,
  };
}
