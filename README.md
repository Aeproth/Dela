# Dela

**Dela** is a cross-platform shared interactive screen experience that lets friends share wallpapers, draw and annotate together in real time, and leave sticky notes on each other's screens.

## Architecture Overview

- `packages/shared` (`@dela/shared`) — Shared TypeScript domain types, Zod validation schemas, permission matrix, and deterministic canvas operation reducer.
- `apps/server` (`@dela/server`) — Fastify + TypeScript backend with built-in SQLite (`node:sqlite` WAL mode) persistence, `scrypt` authentication, HS256 JWTs with rotating refresh tokens + reuse detection, rate limiting, and magic-byte validated private media storage.
- `apps/client` (`@dela/client`) — Apple-inspired minimalist React + TypeScript UI packaged with **Tauri v2 (Rust)** (`apps/client/src-tauri`) for native Windows, macOS, Linux, Android, and iOS integrations.

## Quick Start (Windows)

```powershell
# 1. Install dependencies
npm install

# 2. Run the backend API server (http://127.0.0.1:4000)
npm run dev:server

# 3. Run the web client (http://127.0.0.1:5173) OR native Windows Tauri desktop app
npm run dev:client
# or:
npm run tauri:dev
```

## Testing & Verification

```powershell
npm run build       # Type-check & build shared, server, and client
npm run test        # Run Vitest unit & integration tests across all TS workspaces
npm run test:live   # Boot compiled server, test HTTP auth/profile & persistence across restart
npm run test:rust   # Compile and run Rust unit tests in apps/client/src-tauri
```

## Project Documentation

- [docs/FINAL_TEST_READINESS.md](./docs/FINAL_TEST_READINESS.md) — Complete readiness summary, architecture/protocol matrix, and known limitations.
- [docs/TEST_ENVIRONMENT.md](./docs/TEST_ENVIRONMENT.md) — Isolated local test environment (port `4100`), test accounts, and exact PowerShell scripts.
- [docs/PHYSICAL_TEST_PLAN.md](./docs/PHYSICAL_TEST_PLAN.md) — Step-by-step physical test plan for OnePlus 9 (OxygenOS 14) and Windows 11.
- [docs/android-release-signing-guide.md](./docs/android-release-signing-guide.md) & [docs/windows-release-guide.md](./docs/windows-release-guide.md) — Production build and signing guides.
- [docs/windows-server-production-guide.md](./docs/windows-server-production-guide.md) & [docs/google-play-release-checklist.md](./docs/google-play-release-checklist.md) — Server hosting, Cloudflare Tunnel, backup/restore, and Google Play checklist.
- [TECHNICAL_DECISIONS.md](./TECHNICAL_DECISIONS.md) — Architecture evaluation, technology choices, OS limitations, DB schema, sync protocol, and security design.
- [ROADMAP.md](./ROADMAP.md) — Phased implementation plan and priorities.
- [PROJECT_STATUS.md](./PROJECT_STATUS.md) & [TEST_REPORT.md](./TEST_REPORT.md) — Current verified implementation and automated test report.
