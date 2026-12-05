/**
 * key = value detection for env files, compose, properties, YAML, TOML, JSON,
 * Python dicts and k8s env lists. Shared by the credentials pack (password /
 * token / api key names) and the database pack (DB host / user / name names).
 */
import type { DlpDbConnectionOptions, DlpEntityType, DlpSpanSink } from "../types";
import { buildLineIndex, escapeRegExp, forEachGatedLine, type LineIndex } from "./scan";
import { buildValueSpan, type ValueRules } from "./values";

const DB_PREFIXES = [
  "db",
  "database",
  "pg",
  "postgres",
  "postgresql",
  "mysql",
  "mariadb",
  "mongo",
  "mongodb",
  "redis",
  "mssql",
  "sqlserver",
  "oracle",
  "clickhouse",
  "datasource",
  "jdbc",
];

// A bare `pass` key is too common in prose ("First pass: ..."); only prefixed forms (DB_PASS) count.
const PASSWORD_KEY =
  /(?:^|[._-])(?:passwd|password|pwd|secret)$|[._-]pass$|^(?:pgpassword|redispassword)$/i;
// Token-like keys; their values must also look random (see looksLikeToken).
const TOKEN_KEY =
  /(?:^|[._-])(?:api[._-]?key|apikey|access[._-]?key|secret[._-]?(?:access[._-]?)?key|private[._-]?key|(?:encryption|master|signing|license)[._-]?key|client[._-]?secret|(?:access|refresh|auth|bearer|api|session|id)[._-]?token|token)$/i;
/** Property access on code objects (this.token = ...), not configuration keys. */
const CODE_KEY_PREFIX = /^(?:this|self)\./;
const OPENER_OF: Record<string, string> = { ")": "(", "]": "[", "}": "{", ">": "<" };

function countChar(text: string, char: string): number {
  let count = 0;
  for (const c of text) if (c === char) count++;
  return count;
}

/**
 * `secret: string):` in a signature leaves "string):" as the bare value. Drop trailing
 * colons and closers that have no opener inside the value; `${env.X}` stays intact.
 */
function trimUnbalancedTail(value: string): string {
  let result = value;
  for (;;) {
    const last = result.at(-1);
    if (last === ":" || last === "," || last === ";") {
      result = result.slice(0, -1);
      continue;
    }
    const opener = last ? OPENER_OF[last] : undefined;
    if (!opener || !last || countChar(result, last) <= countChar(result, opener)) return result;
    result = result.slice(0, -1);
  }
}

/** Plain keys only count at line start and near a database anchor. `NAME` is case-sensitive (Django). */
const PLAIN_KEY: Record<string, DlpEntityType> = {
  host: "DBHOST",
  hostname: "DBHOST",
  server: "DBHOST",
  user: "DBUSER",
  username: "DBUSER",
  database: "DBNAME",
  dbname: "DBNAME",
};

// A `#` only starts a comment after whitespace (dotenv, YAML, shell); inside a value it is data.
const KV_BARE =
  /(?<![A-Za-z0-9_.\-{$])(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*[=:][ \t]*("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s,;#"'`][^\s,;"'`]*)/g;
const KV_QUOTED =
  /(["'])([A-Za-z_][A-Za-z0-9_.-]*)\1[ \t]*[:=][ \t]*(["'])((?:\\.|(?!\3)[^\\\n])*)\3/g;
const K8S_ENV =
  /-[ \t]+name:[ \t]*["']?([A-Za-z_][A-Za-z0-9_]*)["']?[ \t]*\r?\n[ \t]+value:[ \t]*("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s#]\S*)/g;
/** Characters that end an unquoted secret: whitespace and quotes only. */
function isSecretValueEnd(code: number): boolean {
  // space, \t, \n, \v, \f, \r, ", ', `, NBSP, and the other Unicode spaces / line separators
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x60 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}
/** Longer credentials (JWTs, PEM bodies) are caught by the format detectors instead. */
const MAX_SECRET_VALUE_LENGTH = 1024;
const KV_GATE_WORDS =
  /pass|pwd|secret|token|key|credential|host|user|name|database|catalog|server|addr|login|uid/i;
const LINE_START_PREFIX = /^\s*(?:-\s+)?(?:export\s+)?$/;

export interface KeyValueDetectorConfig {
  credentials: boolean;
  dbConnection: boolean;
  rules: ValueRules;
  db: DlpDbConnectionOptions;
}

interface KeyClass {
  type: DlpEntityType;
  dbComponent: boolean;
  tokenKey?: boolean;
}

export function createKeyValueDetector(config: KeyValueDetectorConfig) {
  const prefixes = [...DB_PREFIXES, ...config.db.extraKeyPrefixes.map(escapeRegExp)].join("|");
  const dbKey = (components: string) =>
    new RegExp(`(?:^|[._-])(?:${prefixes})[._-]?(?:${components})$`, "i");
  const hostKey = dbKey("host|hostname|server|addr|address");
  const userKey = dbKey("user|username|login|uid");
  const nameKey = dbKey("name|database|db|dbname|catalog");
  const anchorKey = new RegExp(`(?:${prefixes})[._-]?(?:host|user|pass|name|url|uri)`, "i");
  const anchorSection = /^\s*\[(?:client|mysql|mysqld|postgresql|database)\]/i;
  const anchorWords =
    /\bdatasource\b|\bDATABASES\b|(?:postgres(?:ql)?|mysql|mongodb|redis|sqlserver)(?:\+\w+)?:\/\//i;
  const engineDb = /postgres|mysql|oracle|sqlserver|mssql/i;

  const isAnchorLine = (line: string) =>
    anchorKey.test(line) ||
    anchorSection.test(line) ||
    anchorWords.test(line) ||
    // two cheap checks instead of /ENGINE.*(db)/, which is quadratic on repeated "ENGINE"
    (line.includes("ENGINE") && engineDb.test(line));

  const classify = (key: string, plainAllowed: boolean): KeyClass | null => {
    if (CODE_KEY_PREFIX.test(key)) return null;
    if (PASSWORD_KEY.test(key)) {
      return config.credentials || config.dbConnection
        ? { type: "SECRET", dbComponent: false }
        : null;
    }
    if (config.credentials && TOKEN_KEY.test(key)) {
      return { type: "SECRET", dbComponent: false, tokenKey: true };
    }
    if (!config.dbConnection) return null;
    if (hostKey.test(key)) return { type: "DBHOST", dbComponent: true };
    if (userKey.test(key)) return { type: "DBUSER", dbComponent: true };
    if (nameKey.test(key)) return { type: "DBNAME", dbComponent: true };
    if (!plainAllowed) return null;
    const plain = key === "NAME" ? "DBNAME" : PLAIN_KEY[key.toLowerCase()];
    return plain ? { type: plain, dbComponent: true } : null;
  };

  return {
    id: "key-value",
    detect(text: string, sink: DlpSpanSink): void {
      let lines: LineIndex | null = null;
      let anchorLines: boolean[] | null = null;
      const window = config.db.anchorWindowLines;

      const anchored = (position: number): boolean => {
        lines ??= buildLineIndex(text);
        if (!anchorLines) {
          anchorLines = text.split("\n").map(isAnchorLine);
        }
        const line = lines.lineOf(position);
        for (
          let k = Math.max(0, line - window);
          k <= Math.min(lines.lineCount - 1, line + window);
          k++
        ) {
          if (anchorLines[k]) return true;
        }
        return false;
      };

      // Range of the last secret that was extended past ',' / ';'. Matches that start inside
      // it are already covered by that span and are skipped, which keeps "pwd=x;pwd=x;..."
      // on one long line linear instead of rescanning 1 KiB per match. Matches outside the
      // range (earlier quoted pairs on the line, the k8s pass) are unaffected.
      let extendedStart = -1;
      let extendedEnd = -1;

      const emit = (
        key: string,
        kind: KeyClass,
        start: number,
        length: number,
        priority: number,
        /** KV_QUOTED passes the range inside the quotes, so the first char cannot tell. */
        insideQuotes = false
      ): void => {
        if (start > extendedStart && start < extendedEnd) return;
        const first = text[start];
        const quoted = insideQuotes || first === '"' || first === "'";
        let end = start + length;
        if (!quoted) {
          if (kind.type === "SECRET") {
            // Never stop a secret at ',' or ';': a truncated password leaks its tail.
            // Over-reach into neighbouring text is resolved by higher-priority detectors.
            const limit = Math.min(text.length, start + MAX_SECRET_VALUE_LENGTH);
            while (end < limit && !isSecretValueEnd(text.charCodeAt(end))) end++;
            if (end > start + length) {
              extendedStart = start;
              extendedEnd = end;
            }
          }
          end = start + trimUnbalancedTail(text.slice(start, end)).length;
        }
        sink(
          buildValueSpan(config.rules, text, {
            start,
            end,
            type: kind.type,
            priority,
            detector: kind.dbComponent ? "db-key-value" : "key-value",
            key,
            dbComponent: kind.dbComponent,
            fromKeyValue: true,
            quoted,
            tokenKey: kind.tokenKey,
          })
        );
      };

      forEachGatedLine(
        text,
        (line) => (line.includes("=") || line.includes(":")) && KV_GATE_WORDS.test(line),
        (line, offset) => {
          for (const match of line.matchAll(KV_BARE)) {
            const key = match[1];
            const keyStart = (match.index ?? 0) + match[0].indexOf(key);
            const atLineStart = LINE_START_PREFIX.test(line.slice(0, keyStart));
            const kind = classify(
              key,
              atLineStart && config.dbConnection && anchored(offset + keyStart)
            );
            if (!kind) continue;
            const valueStart = offset + (match.index ?? 0) + match[0].length - match[2].length;
            emit(key, kind, valueStart, match[2].length, atLineStart ? 20 : 18);
          }
          for (const match of line.matchAll(KV_QUOTED)) {
            const key = match[2];
            const kind = classify(
              key,
              config.dbConnection && anchored(offset + (match.index ?? 0))
            );
            if (!kind) continue;
            const valueStart = offset + (match.index ?? 0) + match[0].length - match[4].length - 1;
            emit(key, kind, valueStart, match[4].length, 20, true);
          }
        }
      );

      if (!text.includes("name:")) return;
      for (const match of text.matchAll(K8S_ENV)) {
        const key = match[1];
        const kind = classify(key, false);
        if (!kind) continue;
        const valueStart = (match.index ?? 0) + match[0].length - match[2].length;
        emit(key, kind, valueStart, match[2].length, 22);
      }
    },
  };
}
