/**
 * Golden corpus for database connection details (docs/security/outbound-dlp.md appendix A.1).
 * Expected outputs are exact: a "no leak + restores" check alone missed a structural
 * break in the prototype (appendix A.3 #1).
 */
import { describe, expect, test } from "vitest";
import { createDlpEngine, type DlpEntityType } from "@/lib/dlp";
import { placeholderDigest } from "@/lib/dlp/token";

const KEY = new Uint8Array(32).fill(7);
const SCOPE = "key-42";
const engine = createDlpEngine({ hmacKey: KEY, scope: SCOPE });

const tok = (type: DlpEntityType, value: string) =>
  `DLP_${type}_${placeholderDigest(KEY, SCOPE, type, value).slice(0, 8)}`;

function mask(text: string): string {
  return engine.maskSegments([text]).segments[0];
}

function expectRoundTrip(text: string): void {
  const result = engine.maskSegments([text]);
  expect(engine.restore(result.segments[0], result.mapping)).toBe(text);
}

const lines = (...parts: string[]) => parts.join("\n");

describe("db connection golden corpus", () => {
  test("dotenv: URI with percent-encoded password, redis password-only, key/value forms", () => {
    const input = lines(
      "DSN=postgres://kestrel:p%40ssW0rd!@10.0.3.12:5432/claude-code-hub",
      "REDIS_URL=redis://:R3d1sPass@redis.internal.example.com:6379/0",
      "DB_HOST=pg-prod.cluster-abc123.us-east-1.rds.amazonaws.com",
      "DB_USER=app_rw",
      'DB_PASSWORD="Xk9#mQ2$vL"',
      "DB_POOL_MAX=20",
      "DB_PASSWORD_REF=${DB_PASSWORD}"
    );
    expect(mask(input)).toBe(
      lines(
        `DSN=postgres://${tok("DBUSER", "kestrel")}:${tok("SECRET", "p%40ssW0rd!")}@${tok("DBHOST", "10.0.3.12")}:5432/${tok("DBNAME", "claude-code-hub")}`,
        `REDIS_URL=redis://:${tok("SECRET", "R3d1sPass")}@${tok("DBHOST", "redis.internal.example.com")}:6379/0`,
        `DB_HOST=${tok("DBHOST", "pg-prod.cluster-abc123.us-east-1.rds.amazonaws.com")}`,
        `DB_USER=${tok("DBUSER", "app_rw")}`,
        `DB_PASSWORD="${tok("SECRET", "Xk9#mQ2$vL")}"`,
        "DB_POOL_MAX=20",
        "DB_PASSWORD_REF=${DB_PASSWORD}"
      )
    );
    expectRoundTrip(input);
  });

  test("docker compose: only the literal defaults inside ${VAR:-default} are masked", () => {
    const input = lines(
      "      POSTGRES_PASSWORD: Sup3rS3cret",
      "      DSN: postgresql://${DB_USER:-postgres}:${DB_PASSWORD:-Sup3rS3cret}@${DB_HOST:-postgres}:5432/${DB_NAME:-claude_code_hub}",
      "      REDIS_URL: redis://redis:6379"
    );
    const secret = tok("SECRET", "Sup3rS3cret");
    expect(mask(input)).toBe(
      lines(
        `      POSTGRES_PASSWORD: ${secret}`,
        `      DSN: postgresql://\${DB_USER:-postgres}:\${DB_PASSWORD:-${secret}}@\${DB_HOST:-postgres}:5432/\${DB_NAME:-${tok("DBNAME", "claude_code_hub")}}`,
        "      REDIS_URL: redis://redis:6379"
      )
    );
  });

  test("mongodb multi-host URI keeps ports and options", () => {
    const input =
      'MONGODB_URI="mongodb://admin:Mongo%23Pass@mongo1.corp.local:27017,mongo2.corp.local:27017/orders?replicaSet=rs0&authSource=admin"';
    expect(mask(input)).toBe(
      `MONGODB_URI="mongodb://admin:${tok("SECRET", "Mongo%23Pass")}@${tok("DBHOST", "mongo1.corp.local")}:27017,${tok("DBHOST", "mongo2.corp.local")}:27017/${tok("DBNAME", "orders")}?replicaSet=rs0&authSource=admin"`
    );
  });

  test("JDBC: query-string and semicolon parameters", () => {
    const input = lines(
      "url: jdbc:mysql://10.1.2.3:3306/billing?user=billing_svc&password=B1ll!ng&useSSL=true",
      "jdbc:sqlserver://sql01.corp.local:1433;databaseName=hr;user=sa_hr;password=Hr$ecret2024;encrypt=true"
    );
    expect(mask(input)).toBe(
      lines(
        `url: jdbc:mysql://${tok("DBHOST", "10.1.2.3")}:3306/${tok("DBNAME", "billing")}?user=${tok("DBUSER", "billing_svc")}&password=${tok("SECRET", "B1ll!ng")}&useSSL=true`,
        `jdbc:sqlserver://${tok("DBHOST", "sql01.corp.local")}:1433;databaseName=${tok("DBNAME", "hr")};user=${tok("DBUSER", "sa_hr")};password=${tok("SECRET", "Hr$ecret2024")};encrypt=true`
      )
    );
  });

  test("ADO.NET inside JSON: transport prefix and port stay readable", () => {
    const input =
      '{"ConnectionStrings": {"Default": "Server=tcp:acme-sql.database.windows.net,1433;Initial Catalog=crm;User ID=crm_admin;Password=Cr@mP4ss;Encrypt=True;"}}';
    expect(mask(input)).toBe(
      `{"ConnectionStrings": {"Default": "Server=tcp:${tok("DBHOST", "acme-sql.database.windows.net")},1433;Initial Catalog=${tok("DBNAME", "crm")};User ID=${tok("DBUSER", "crm_admin")};Password=${tok("SECRET", "Cr@mP4ss")};Encrypt=True;"}}`
    );
  });

  test("libpq keyword string", () => {
    const input =
      'conn = psycopg2.connect("host=10.0.3.12 port=5432 dbname=claude-code-hub user=kestrel password=s3cr3t sslmode=require")';
    expect(mask(input)).toBe(
      `conn = psycopg2.connect("host=${tok("DBHOST", "10.0.3.12")} port=5432 dbname=${tok("DBNAME", "claude-code-hub")} user=${tok("DBUSER", "kestrel")} password=${tok("SECRET", "s3cr3t")} sslmode=require")`
    );
  });

  test('Django settings: "PASSWORD": "x" keeps its JSON structure', () => {
    const input = lines(
      "DATABASES = {",
      '    "default": {',
      '        "ENGINE": "django.db.backends.postgresql",',
      '        "NAME": "shop",',
      '        "USER": "shop_owner",',
      '        "PASSWORD": "Dj@ngoPw",',
      '        "HOST": "db.shop.internal",',
      '        "PORT": "5432",',
      "    }",
      "}"
    );
    expect(mask(input)).toBe(
      lines(
        "DATABASES = {",
        '    "default": {',
        '        "ENGINE": "django.db.backends.postgresql",',
        `        "NAME": "${tok("DBNAME", "shop")}",`,
        `        "USER": "${tok("DBUSER", "shop_owner")}",`,
        `        "PASSWORD": "${tok("SECRET", "Dj@ngoPw")}",`,
        `        "HOST": "${tok("DBHOST", "db.shop.internal")}",`,
        '        "PORT": "5432",',
        "    }",
        "}"
      )
    );
  });

  test("Spring YAML: plain username key counts near the datasource anchor", () => {
    const input = lines(
      "spring:",
      "  datasource:",
      "    url: jdbc:postgresql://pg.internal.corp:5432/orders",
      "    username: orders_app",
      "    password: 0rd3rs!"
    );
    expect(mask(input)).toBe(
      lines(
        "spring:",
        "  datasource:",
        `    url: jdbc:postgresql://${tok("DBHOST", "pg.internal.corp")}:5432/${tok("DBNAME", "orders")}`,
        `    username: ${tok("DBUSER", "orders_app")}`,
        `    password: ${tok("SECRET", "0rd3rs!")}`
      )
    );
  });

  test("k8s env list: values classified by the preceding name", () => {
    const input = lines(
      "env:",
      "  - name: DB_HOST",
      "    value: pg.prod.internal",
      "  - name: DB_PASSWORD",
      '    value: "K8sS3cret!"',
      "  - name: LOG_LEVEL",
      "    value: info"
    );
    expect(mask(input)).toBe(
      lines(
        "env:",
        "  - name: DB_HOST",
        `    value: ${tok("DBHOST", "pg.prod.internal")}`,
        "  - name: DB_PASSWORD",
        `    value: "${tok("SECRET", "K8sS3cret!")}"`,
        "  - name: LOG_LEVEL",
        "    value: info"
      )
    );
  });

  test("client CLIs: per-tool flag semantics (psql -p is a port)", () => {
    const input = lines(
      "mysql -h 10.1.2.3 -u billing_svc -pMyR00tPw billing",
      "PGPASSWORD=s3cr3t psql -h 10.0.3.12 -U kestrel -d claude-code-hub -p 5432",
      "redis-cli -h redis.internal.example.com -a R3d1sPass",
      "sqlcmd -S sql01.corp.local -U sa_hr -P 'Hr$ecret2024'"
    );
    expect(mask(input)).toBe(
      lines(
        `mysql -h ${tok("DBHOST", "10.1.2.3")} -u ${tok("DBUSER", "billing_svc")} -p${tok("SECRET", "MyR00tPw")} billing`,
        `PGPASSWORD=${tok("SECRET", "s3cr3t")} psql -h ${tok("DBHOST", "10.0.3.12")} -U ${tok("DBUSER", "kestrel")} -d ${tok("DBNAME", "claude-code-hub")} -p 5432`,
        `redis-cli -h ${tok("DBHOST", "redis.internal.example.com")} -a ${tok("SECRET", "R3d1sPass")}`,
        `sqlcmd -S ${tok("DBHOST", "sql01.corp.local")} -U ${tok("DBUSER", "sa_hr")} -P '${tok("SECRET", "Hr$ecret2024")}'`
      )
    );
  });

  test("SQL password literals", () => {
    const input = lines(
      "CREATE USER report WITH PASSWORD 'R3p0rt!';",
      "ALTER USER 'app'@'%' IDENTIFIED BY 'N3wPass';"
    );
    expect(mask(input)).toBe(
      lines(
        `CREATE USER report WITH PASSWORD '${tok("SECRET", "R3p0rt!")}';`,
        `ALTER USER 'app'@'%' IDENTIFIED BY '${tok("SECRET", "N3wPass")}';`
      )
    );
  });

  test("strong values propagate into error logs and prose, including decoded forms", () => {
    const input = lines(
      "$ cat .env",
      "DB_HOST=10.20.30.40",
      "DB_PASSWORD=Pr0p@gate!",
      "$ psql -h 10.20.30.40 -U report_ro",
      'psql: error: connection to server at "10.20.30.40", port 5432 failed: FATAL: password authentication failed for user "report_ro"',
      "note: Pr0p@gate! was rotated; decoded form p@ssW0rd! also leaked; see postgres://u1:p%40ssW0rd!@10.9.9.9/x"
    );
    const host = tok("DBHOST", "10.20.30.40");
    const secret = tok("SECRET", "Pr0p@gate!");
    const user = tok("DBUSER", "report_ro");
    expect(mask(input)).toBe(
      lines(
        "$ cat .env",
        `DB_HOST=${host}`,
        `DB_PASSWORD=${secret}`,
        `$ psql -h ${host} -U ${user}`,
        `psql: error: connection to server at "${host}", port 5432 failed: FATAL: password authentication failed for user "${user}"`,
        `note: ${secret} was rotated; decoded form ${tok("SECRET", "p@ssW0rd!")} also leaked; see postgres://${tok("DBUSER", "u1")}:${tok("SECRET", "p%40ssW0rd!")}@${tok("DBHOST", "10.9.9.9")}/x`
      )
    );
    expectRoundTrip(input);
  });

  test("negatives stay byte-identical", () => {
    const input = lines(
      "postgres://user:password@localhost:5432/db",
      "DB_PASSWORD=${DB_PASSWORD}",
      "password: <your-password>",
      "HOST=0.0.0.0",
      "see https://example.com/docs?user=alice",
      "psql -p 5432 -h localhost",
      "BYPASS=true",
      "const pool = new Pool({ host: process.env.DB_HOST, password: process.env.DB_PASSWORD });",
      "const dsn = `postgres://${user}:${pass}@${host}:5432`;",
      "redis-cli -h redis -a $REDIS_PASSWORD"
    );
    expect(mask(input)).toBe(input);
  });

  test("weak values are masked in place but do not propagate (appendix A.3 #2)", () => {
    const input = lines(
      "POSTGRES_PASSWORD: postgres",
      "image: postgres:18",
      "postgres://db.internal/app"
    );
    const out = mask(input);
    expect(out).toContain(`POSTGRES_PASSWORD: ${tok("SECRET", "postgres")}`);
    expect(out).toContain("image: postgres:18");
    expect(out).toContain("postgres://");
  });
});
