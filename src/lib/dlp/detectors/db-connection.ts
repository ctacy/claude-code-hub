/**
 * Database connection details, masked per component (password, host, user, database)
 * so the model still sees the shape of the connection. Covers URIs (incl. SQLAlchemy
 * drivers, multi-host, JDBC), ADO.NET/ODBC strings, libpq keyword strings, client
 * CLI flags and SQL password literals. Key/value forms live in key-value.ts.
 *
 * Credentials embedded in non-database URLs (https://user:token@host) are handled
 * here too, as part of the credentials pack.
 */
import type { DlpDbConnectionOptions, DlpEntityType, DlpSpanSink } from "../types";
import { forEachGatedLine, indexOutsideTemplate } from "./scan";
import { buildValueSpan, type ValueRules } from "./values";

const DB_SCHEMES = [
  "postgres",
  "postgresql",
  "mysql",
  "mariadb",
  "mongodb",
  "mongodb+srv",
  "redis",
  "rediss",
  "amqp",
  "amqps",
  "mssql",
  "sqlserver",
  "oracle",
  "clickhouse",
  "cockroachdb",
  "neo4j",
  "neo4j+s",
  "bolt",
  "cassandra",
  "couchbase",
  "couchbases",
  "snowflake",
  "db2",
  "tidb",
];

/** Bounded so one URI can never make the scan super-linear. */
const MAX_URI_LENGTH = 2048;
const URI_AT = new RegExp(
  `(jdbc:)?([A-Za-z][A-Za-z0-9+.-]*):\\/\\/([^\\s'"\`<>]{1,${MAX_URI_LENGTH}})`,
  "y"
);
const SCHEME_CHAR = /[A-Za-z0-9+.:-]/;
const URI_PARAM = /[?&;]([A-Za-z_]+)=([^&;#]*)/g;

const PARAM_TYPE: Record<string, DlpEntityType> = {
  password: "SECRET",
  pass: "SECRET",
  pwd: "SECRET",
  sslpassword: "SECRET",
  user: "DBUSER",
  username: "DBUSER",
  uid: "DBUSER",
  databasename: "DBNAME",
  database: "DBNAME",
  servername: "DBHOST",
};

const ADO_KEY_TYPE: Record<string, DlpEntityType> = {
  server: "DBHOST",
  "data source": "DBHOST",
  address: "DBHOST",
  addr: "DBHOST",
  "network address": "DBHOST",
  host: "DBHOST",
  "initial catalog": "DBNAME",
  database: "DBNAME",
  "user id": "DBUSER",
  uid: "DBUSER",
  user: "DBUSER",
  username: "DBUSER",
  "user name": "DBUSER",
  password: "SECRET",
  pwd: "SECRET",
};
const ADO_HOST_KEYS = new Set([
  "server",
  "data source",
  "address",
  "addr",
  "network address",
  "host",
]);
const ADO_GATE = /server|data source|address|addr|host/i;

const LIBPQ_KEYS =
  "host|hostaddr|dbname|user|password|port|sslmode|connect_timeout|application_name";
const LIBPQ_CANDIDATE = new RegExp(
  `(?<![\\w.-])(?:${LIBPQ_KEYS})=\\S+(?:[ \\t]+(?:${LIBPQ_KEYS})=\\S+)+`,
  "g"
);
const LIBPQ_PAIR = /(?:^|\s)([a-z_]+)=('(?:[^'\\]|\\.)*'|\S+)/g;
const LIBPQ_TYPE: Record<string, DlpEntityType> = {
  host: "DBHOST",
  hostaddr: "DBHOST",
  dbname: "DBNAME",
  user: "DBUSER",
  password: "SECRET",
};

const CLI_LINE =
  /\b(mysql|mysqldump|mariadb|psql|pg_dump|pg_dumpall|pg_restore|redis-cli|mongosh|mongo|mongodump|sqlcmd)\b([^\n]*)/g;
const CLI_FAMILY: Record<string, string> = {
  mysql: "mysql",
  mysqldump: "mysql",
  mariadb: "mysql",
  psql: "psql",
  pg_dump: "psql",
  pg_dumpall: "psql",
  pg_restore: "psql",
  "redis-cli": "redis",
  mongosh: "mongo",
  mongo: "mongo",
  mongodump: "mongo",
  sqlcmd: "sqlcmd",
};
/** Flag semantics differ per tool: psql -p is a port, mysql -p<pw> is a password. */
const CLI_FLAGS: Record<string, Array<[RegExp, DlpEntityType]>> = {
  mysql: [
    [/(?<=\s)-h\s*(\S+)/g, "DBHOST"],
    [/(?<=\s)--host[= ](\S+)/g, "DBHOST"],
    [/(?<=\s)-u\s*(\S+)/g, "DBUSER"],
    [/(?<=\s)--user[= ](\S+)/g, "DBUSER"],
    [/(?<=\s)-p(\S+)/g, "SECRET"],
    [/(?<=\s)--password=(\S+)/g, "SECRET"],
  ],
  psql: [
    [/(?<=\s)-h\s*(\S+)/g, "DBHOST"],
    [/(?<=\s)--host[= ](\S+)/g, "DBHOST"],
    [/(?<=\s)-U\s*(\S+)/g, "DBUSER"],
    [/(?<=\s)--username[= ](\S+)/g, "DBUSER"],
    [/(?<=\s)-d\s*(\S+)/g, "DBNAME"],
    [/(?<=\s)--dbname[= ](\S+)/g, "DBNAME"],
  ],
  redis: [
    [/(?<=\s)-h\s+(\S+)/g, "DBHOST"],
    [/(?<=\s)-a\s+(\S+)/g, "SECRET"],
    [/(?<=\s)--pass\s+(\S+)/g, "SECRET"],
    [/(?<=\s)--user\s+(\S+)/g, "DBUSER"],
  ],
  mongo: [
    [/(?<=\s)--host[= ](\S+)/g, "DBHOST"],
    [/(?<=\s)(?:-u|--username)[= ](\S+)/g, "DBUSER"],
    [/(?<=\s)(?:-p|--password)[= ](\S+)/g, "SECRET"],
  ],
  sqlcmd: [
    [/(?<=\s)-S\s*(\S+)/g, "DBHOST"],
    [/(?<=\s)-U\s*(\S+)/g, "DBUSER"],
    [/(?<=\s)-P\s*(\S+)/g, "SECRET"],
    [/(?<=\s)-d\s*(\S+)/g, "DBNAME"],
  ],
};
const CLI_GATE = /mysql|mariadb|psql|pg_dump|pg_restore|redis-cli|mongo|sqlcmd/;

// `PASSWORD` must not be directly followed by a quote: in `"PASSWORD": "x"` the
// quotes belong to a JSON/dict key, which key-value.ts handles (appendix A.3 #1).
const SQL_PASSWORD =
  /\b(?:IDENTIFIED\s+BY|PASSWORD(?!["'])\s*=?)\s*('(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.)*")/gi;
const SQL_GATE = /password|identified/i;

export interface DbConnectionDetectorConfig {
  credentials: boolean;
  dbConnection: boolean;
  rules: ValueRules;
  db: DlpDbConnectionOptions;
}

export function createDbConnectionDetector(config: DbConnectionDetectorConfig) {
  const schemes = new Set([...DB_SCHEMES, ...config.db.extraSchemes.map((s) => s.toLowerCase())]);
  const isDbScheme = (scheme: string) => {
    const lower = scheme.toLowerCase();
    return schemes.has(lower) || schemes.has(lower.split("+")[0]);
  };

  const emit = (
    sink: DlpSpanSink,
    text: string,
    start: number,
    length: number,
    type: DlpEntityType,
    priority: number,
    detector: string,
    dbComponent = true
  ) => {
    sink(
      buildValueSpan(config.rules, text, {
        start,
        end: start + length,
        type,
        priority,
        detector,
        dbComponent,
      })
    );
  };

  function detectUris(text: string, sink: DlpSpanSink): void {
    let marker = text.indexOf("://");
    while (marker >= 0) {
      let start = marker;
      while (start > 0 && SCHEME_CHAR.test(text[start - 1])) start--;
      let match: RegExpExecArray | null = null;
      // "url:jdbc:mysql://" walks back to "url"; retry after each ':' until a scheme parses.
      while (start < marker) {
        while (start < marker && !/[A-Za-z]/.test(text[start])) start++;
        URI_AT.lastIndex = start;
        match = URI_AT.exec(text);
        if (match) break;
        const colon = text.indexOf(":", start);
        if (colon < 0 || colon >= marker) break;
        start = colon + 1;
      }
      if (!match) {
        marker = text.indexOf("://", marker + 3);
        continue;
      }
      // Never rescan inside a matched URI: keeps the scan linear on "a://a://a://...".
      marker = text.indexOf("://", match.index + match[0].length);

      const dbScheme = isDbScheme(match[2]);
      if (!dbScheme && !config.credentials) continue;
      if (dbScheme && !config.dbConnection) continue;

      const base = match.index + match[0].length - match[3].length;
      const rest = match[3].replace(/[.,)\]]+$/, "");
      const query = indexOutsideTemplate(rest, "?");
      const beforeQuery = query >= 0 ? query : rest.length;
      const at = rest.lastIndexOf("@", beforeQuery - 1);

      if (!dbScheme) {
        // https://user:token@host -> only the secret part; plain usernames stay.
        if (at < 0) continue;
        const colon = indexOutsideTemplate(rest.slice(0, at), ":");
        if (colon >= 0) {
          emit(sink, text, base + colon + 1, at - colon - 1, "SECRET", 30, "url-userinfo", false);
        }
        continue;
      }

      let hostStart = 0;
      if (at >= 0) {
        const userInfo = rest.slice(0, at);
        const colon = indexOutsideTemplate(userInfo, ":");
        emit(sink, text, base, colon >= 0 ? colon : at, "DBUSER", 30, "db-uri");
        if (colon >= 0) emit(sink, text, base + colon + 1, at - colon - 1, "SECRET", 30, "db-uri");
        hostStart = at + 1;
      }

      let hostEnd = rest.length;
      for (const terminator of ["/", "?", ";", "#"]) {
        const index = indexOutsideTemplate(rest, terminator, hostStart);
        if (index >= 0 && index < hostEnd) hostEnd = index;
      }
      for (let i = hostStart; i < hostEnd; ) {
        let next = indexOutsideTemplate(rest, ",", i);
        if (next < 0 || next > hostEnd) next = hostEnd;
        const hostPort = rest.slice(i, next);
        const hostLength = hostPort.startsWith("[")
          ? hostPort.indexOf("]") + 1
          : indexOutsideTemplate(hostPort, ":");
        emit(
          sink,
          text,
          base + i,
          hostLength > 0 ? hostLength : hostPort.length,
          "DBHOST",
          30,
          "db-uri"
        );
        i = next + 1;
      }

      if (rest[hostEnd] === "/") {
        let nameEnd = rest.length;
        for (const terminator of ["/", "?", ";", "#"]) {
          const index = indexOutsideTemplate(rest, terminator, hostEnd + 1);
          if (index >= 0 && index < nameEnd) nameEnd = index;
        }
        emit(sink, text, base + hostEnd + 1, nameEnd - hostEnd - 1, "DBNAME", 30, "db-uri");
      }

      for (const param of rest.matchAll(URI_PARAM)) {
        const type = PARAM_TYPE[param[1].toLowerCase()];
        if (!type) continue;
        const valueStart = base + (param.index ?? 0) + param[0].length - param[2].length;
        emit(sink, text, valueStart, param[2].length, type, 30, "db-uri");
      }
    }
  }

  /** ADO.NET / ODBC: linear split on ';' instead of a backtracking candidate regex. */
  function detectAdo(text: string, sink: DlpSpanSink): void {
    forEachGatedLine(
      text,
      (line) => line.includes(";") && line.includes("=") && ADO_GATE.test(line),
      (line, offset) => {
        // Quotes delimit the connection string inside JSON/code; analyse each unquoted run.
        let runStart = 0;
        for (let i = 0; i <= line.length; i++) {
          const char = line[i];
          if (i < line.length && char !== '"' && char !== "'" && char !== "`") continue;
          analyseAdoRun(line.slice(runStart, i), offset + runStart, text, sink);
          runStart = i + 1;
        }
      }
    );
  }

  function analyseAdoRun(run: string, runOffset: number, text: string, sink: DlpSpanSink): void {
    if (!run.includes(";")) return;
    const pairs: Array<{ type: DlpEntityType; key: string; start: number; length: number }> = [];
    let partStart = 0;
    for (let i = 0; i <= run.length; i++) {
      if (i < run.length && run[i] !== ";") continue;
      const part = run.slice(partStart, i);
      const equals = part.indexOf("=");
      if (equals > 0) {
        const key = part.slice(0, equals).trim().toLowerCase().replace(/\s+/g, " ");
        const type = ADO_KEY_TYPE[key];
        if (type) {
          const rawValue = part.slice(equals + 1);
          const leading = rawValue.length - rawValue.trimStart().length;
          pairs.push({
            type,
            key,
            start: runOffset + partStart + equals + 1 + leading,
            length: rawValue.trim().length,
          });
        }
      }
      partStart = i + 1;
    }
    if (pairs.length < 2 || !pairs.some((pair) => ADO_HOST_KEYS.has(pair.key))) return;
    for (const pair of pairs) emit(sink, text, pair.start, pair.length, pair.type, 28, "db-ado");
  }

  function detectLibpq(text: string, sink: DlpSpanSink): void {
    forEachGatedLine(
      text,
      (line) => line.includes("password=") || line.includes("dbname=") || line.includes("host="),
      (line, offset) => {
        for (const candidate of line.matchAll(LIBPQ_CANDIDATE)) {
          for (const pair of candidate[0].matchAll(LIBPQ_PAIR)) {
            const type = LIBPQ_TYPE[pair[1]];
            if (!type) continue;
            const valueStart =
              offset + (candidate.index ?? 0) + (pair.index ?? 0) + pair[0].length - pair[2].length;
            emit(sink, text, valueStart, pair[2].length, type, 27, "db-libpq");
          }
        }
      }
    );
  }

  function detectCli(text: string, sink: DlpSpanSink): void {
    if (!CLI_GATE.test(text)) return;
    for (const match of text.matchAll(CLI_LINE)) {
      const tailStart = (match.index ?? 0) + match[0].length - match[2].length;
      for (const [flag, type] of CLI_FLAGS[CLI_FAMILY[match[1]]]) {
        for (const value of match[2].matchAll(flag)) {
          if (value[1].includes("://")) continue; // the URI scan owns it
          const valueStart = tailStart + (value.index ?? 0) + value[0].length - value[1].length;
          emit(sink, text, valueStart, value[1].length, type, 25, "db-cli");
        }
      }
    }
  }

  function detectSql(text: string, sink: DlpSpanSink): void {
    if (!SQL_GATE.test(text)) return;
    for (const match of text.matchAll(SQL_PASSWORD)) {
      const valueStart = (match.index ?? 0) + match[0].length - match[1].length;
      emit(sink, text, valueStart, match[1].length, "SECRET", 24, "db-sql");
    }
  }

  return {
    id: "db-connection",
    detect(text: string, sink: DlpSpanSink): void {
      if (text.includes("://")) detectUris(text, sink);
      if (!config.dbConnection) return;
      detectAdo(text, sink);
      detectLibpq(text, sink);
      detectCli(text, sink);
      detectSql(text, sink);
    },
  };
}
