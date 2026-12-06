# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository Info

- **Source**: https://github.com/ding113/claude-code-hub
- **PR Target Branch**: `dev` (all pull requests must target the dev branch)

## Critical Rules

1. **No Emoji in Code** - Never use emoji characters in any code, comments, or string literals
2. **Test Coverage** - All new features must have unit test coverage of at least 80%
3. **i18n Required** - All user-facing strings must use i18n (5 languages supported). Never hardcode display text
4. **Pre-commit Checklist** - Before committing, always run:
   ```bash
   bun run build      # Production build
   bun run lint       # Biome check
   bun run lint:fix   # Biome auto-fix
   bun run typecheck  # TypeScript check (uses tsgo)
   bun run test       # Run Vitest tests
   ```

## Build & Development Commands

```bash
# Development
bun install               # Install dependencies
bun run dev               # Run tsgo preflight, then start dev server (port 13500)

# Build & Production
bun run build             # Run tsgo preflight, then build for production
bun run start             # Start production server

# Quality Checks
bun run typecheck         # Type check with tsgo (faster)
bun run lint              # Lint with Biome
bun run lint:fix          # Auto-fix lint issues
bun run format            # Format code

# Testing
bun run test              # Run unit tests (vitest)
bun run test:ui           # Interactive test UI
bun run test:coverage     # Coverage report
bunx vitest run <file>    # Run single test file
bunx vitest run -t "test name"  # Run specific test

# Dev environment (via dev/Makefile)
cd dev && make dev        # Start all services (PG + Redis + app)
cd dev && make db         # Start only database services
```

## Database Migration Workflow

**IMPORTANT**: Never create SQL migration files manually. Always follow this workflow:

1. **Modify schema** - Edit `src/drizzle/schema.ts`
2. **Generate migration** - Run `bun run db:generate`
3. **Verify journal integrity** - Run `git diff drizzle/meta/_journal.json` and confirm **no upstream migration files (idx 0–9999) were deleted**. If any `drizzle/0[0-9]{3}_*.sql` files appear as deleted, restore them immediately with `git restore --source=HEAD -- <file>` and re-insert their journal entries manually.
4. **Review generated SQL** - Check the generated file in `drizzle/` directory
5. **Edit if necessary** - Make any required adjustments to the generated SQL
6. **Apply migration** - Run `bun run db:migrate` or let `AUTO_MIGRATE=true` handle it on startup

```bash
bun run db:generate       # Generate Drizzle migrations from schema changes
bun run db:migrate        # Apply migrations
bun run db:push           # Push schema changes (dev only)
bun run db:studio         # Open Drizzle Studio
```

## Migration Namespace Convention

This repository is a fork of [ding113/claude-code-hub](https://github.com/ding113/claude-code-hub).
To avoid migration sequence collisions between upstream and this fork, migrations use separate number namespaces:

| Range | Owner | Example |
|-------|-------|---------|
| `0` – `9999` | Upstream (ding113) | `0106_calm_firebird.sql` |
| `10000` and above | This fork | `10000_request_io_log.sql` |

**Rules:**

- **Never manually create migration files.** Always use `bun run db:generate` — Drizzle auto-increments from the last entry in `drizzle/meta/_journal.json`.
- Because the journal already ends at `idx=10006`, the next `bun run db:generate` will produce `idx=10007` automatically.
- Timestamps (`when`) interleave between the two ranges: an upstream migration synced later can be older than an already-applied fork migration, and Drizzle's migrator alone would skip it silently. `src/lib/migrations/catch-up.ts` applies such entries at startup (identified by hash, falling back to `when`). `bun run validate:migrations` therefore requires `when` to be strictly increasing within each range and unique across the journal.
- When syncing upstream: new upstream migrations (e.g., `109`, `110`) are inserted into the journal **between** the last upstream entry and `10000`. They execute before fork migrations, which is the correct order (upstream schema first, fork features on top).
- Fork-local migrations must **never** use idx below `10000`.

## Architecture Overview

### Tech Stack
- **Framework**: Next.js 16 (App Router) + Hono for API routes
- **Database**: PostgreSQL (Drizzle ORM) + Redis (ioredis)
- **UI**: React 19 + shadcn/ui + Tailwind CSS + Recharts
- **Package Manager**: Bun (1.3+)
- **Testing**: Vitest + happy-dom

### Directory Structure
```
src/
├── app/
│   ├── [locale]/dashboard/    # Dashboard UI pages
│   ├── api/
│   │   ├── v1/                # REST management API + OpenAPI docs
│   │   └── actions/           # Legacy Server Action adapter (deprecated)
│   └── v1/                    # Proxy API (Claude/OpenAI compatible)
│       └── _lib/
│           ├── proxy/         # Core proxy pipeline
│           ├── converters/    # Format converters (claude/openai/codex/gemini)
│           └── codex/         # Codex CLI adapter
├── actions/                   # Server Actions reused by REST handlers
├── lib/                       # Core business logic
│   ├── session-manager.ts     # Session & context caching
│   ├── circuit-breaker.ts     # Provider health management
│   ├── rate-limit/            # Multi-dimensional rate limiting
│   └── redis/                 # Redis utilities
├── repository/                # Drizzle ORM data access layer
└── drizzle/
    └── schema.ts              # Database schema definition
```

### Core Proxy Flow
The proxy pipeline (`src/app/v1/_lib/proxy-handler.ts`) processes requests through a guard chain:

```
Request -> GuardPipeline -> [auth -> sensitive -> client -> model -> version -> probe ->
                            session -> warmup -> requestFilter -> rateLimit ->
                            provider -> providerRequestFilter -> messageContext] ->
           ProxyForwarder -> ProxyResponseHandler -> Response
```

Key components:
- **GuardPipeline** (`guard-pipeline.ts`): Configurable chain of request guards
- **ProxySession** (`session.ts`): Request context holder
- **ProxyForwarder** (`forwarder.ts`): Handles upstream API calls
- **ProviderResolver** (`provider-selector.ts`): Load balancing with weight/priority
- **Format Converters** (`converters/`): Bidirectional format translation

### API Layer
- **Proxy endpoints**: `/v1/messages`, `/v1/chat/completions`, `/v1/responses`
- **Management API**: `/api/v1/*` - RESTful management surface documented by OpenAPI
- **Legacy Management API**: `/api/actions/{module}/{action}` - Deprecated Server Action adapter, retained behind `ENABLE_LEGACY_ACTIONS_API`
- **Docs**: `/api/v1/scalar` (Scalar UI), `/api/v1/docs` (Swagger), `/api/v1/openapi.json`
- **OpenAPI checks**: `bun run test:v1`, `bun run openapi:check`, `bun run openapi:lint`

## Code Conventions

- **Path alias**: `@/` maps to `./src/`
- **Formatting**: Biome (double quotes, trailing commas, 2-space indent, 100 char width)
- **Exports**: Prefer named exports over default exports
- **i18n**: Use `next-intl` for internationalization (5 languages: zh-CN, zh-TW, en, ja, ru)
- **Testing**: Unit tests in `tests/unit/`, integration in `tests/integration/`, source-adjacent tests in `src/**/*.test.ts`

## Environment Variables

Critical variables (see `.env.example` for full list):
- `ADMIN_TOKEN`: Admin login token (required)
- `DSN`: PostgreSQL connection string
- `REDIS_URL`: Redis connection URL
- `ENABLE_RATE_LIMIT`: Toggle rate limiting
- `SESSION_TTL`: Session cache TTL (default 300s)
- `AUTO_MIGRATE`: Auto-run migrations on startup
