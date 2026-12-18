# Contributor Guide

## Welcome & Project Overview

**Prune** is a Linux system maintenance desktop utility built with **Electrobun 2.0.8** (Bun main process + WebKitGTK webview), **React 18**, **Tailwind CSS v4**, **Vite 7**, and **strict TypeScript**. It helps users inspect disk usage, safely clean caches and logs, monitor live hardware telemetry, apply native/Flatpak/firmware updates, and run one-tap system optimization.

## Quick Start

1. Install dependencies: `bun install`
2. Run the verification suite: `bun run check`
3. Launch the desktop app: `bun run dev`

See [LOCAL_SETUP_ENV.md](./LOCAL_SETUP_ENV.md) for full setup details.

## Project Structure Walkthrough

- `src/shared/` — Process-neutral RPC contracts (`rpc.ts`), typed errors (`errors.ts`), and DTO schemas (`schemas/*.ts`).
- `src/bun/platform/` — Stateless Linux primitives (command runner, distro detection, `/proc` & `/sys` probes, logger).
- `src/bun/engine/` — Stateful backend core (SQLite DB, job supervisor, event bus, trash service, privilege session).
- `src/bun/domains/` — Vertical feature slices (`overview`, `storage`, `cleaner`, `telemetry`, `updates`, `firmware-drivers`).
- `src/mainview/` — React 18 + Tailwind v4 frontend (`features/` mirrors backend domains 1:1; `shared-ui/` holds the app shell and primitives).
- `ops/` — Polkit policy, Python 3 NDJSON privileged helper (`ops/helper/prune_helper_core.py`), and boundary/repo scripts.

For a complete file-by-file index, see [docs/CODEBASE_DIRECTORY_AND_FILE_INDEX.md](./docs/CODEBASE_DIRECTORY_AND_FILE_INDEX.md).

## Architecture at a Glance

Frontend components in `src/mainview/` communicate with the Bun backend exclusively through typed Electrobun RPC (`#shared/rpc.ts` and `src/mainview/rpc-client.ts`). Backend domains orchestrate `platform/` primitives and `engine/` services, and delegate root-level operations to the Python 3 NDJSON helper via `pkexec`.

See [docs/ARCHITECTURE_OVERVIEW.md](./docs/ARCHITECTURE_OVERVIEW.md) for the full diagram and design decisions.

## Key Features & Where to Find Them

| Feature | Frontend View | Backend Domain |
| --- | --- | --- |
| Overview & One-Tap Optimize | `src/mainview/features/overview/OverviewPanel.tsx` | `src/bun/domains/overview/` |
| Storage Treemap & Staging | `src/mainview/features/storage/StoragePanel.tsx` | `src/bun/domains/storage/` |
| System Cleaner | `src/mainview/features/cleaner/CleanerPanel.tsx` | `src/bun/domains/cleaner/` |
| Live Telemetry | `src/mainview/features/telemetry/TelemetryPanel.tsx` | `src/bun/domains/telemetry/` |
| Package Updates | `src/mainview/features/updates/UpdatesPanel.tsx` | `src/bun/domains/updates/` |
| Firmware & Drivers | `src/mainview/features/firmware-drivers/FirmwareDriversPanel.tsx` | `src/bun/domains/firmware-drivers/` |
| Trash & Action History | `src/mainview/features/trash-history/TrashHistoryPanel.tsx` | `src/bun/engine/trash.ts` & `db.ts` |

## How to Test

- Run all unit and sandboxed integration tests: `bun run test`
- Run full typecheck, Biome lint, boundary check, and tests: `bun run check`
- All OS-level commands and filesystem mutations in tests use mocked/sandboxed adapters — never run destructive tests against real host paths.

## Coding Conventions

- **Strict Boundaries:** Run `bun run boundaries` to verify layer and domain isolation.
- **No Shell Strings:** Pass explicit `string[]` argv arrays to `CommandRunner` (`src/bun/platform/exec.ts`); never use `sh -c` with user input.
- **File-Level JSDoc:** Every file in `src/` carries a `@file`, `@description`, `@architecture`, `@agent_note` header block.
- **Formatting:** Enforced by Biome (`bun run lint:fix`).

## Where Documentation Lives

- [docs/README.md](./docs/README.md) — Index of all technical documentation.
- [docs/ARCHITECTURE_OVERVIEW.md](./docs/ARCHITECTURE_OVERVIEW.md) — System architecture and boundaries.
- [docs/ENDPOINT_MAPPING.md](./docs/ENDPOINT_MAPPING.md) — RPC request and push event mapping.
- [docs/VIEWS_AND_COMPONENTS_CATALOG.md](./docs/VIEWS_AND_COMPONENTS_CATALOG.md) — Frontend views and shared UI catalog.
- [docs/BACKEND_API_AND_DATA_MODELS.md](./docs/BACKEND_API_AND_DATA_MODELS.md) — SQLite tables and shared DTOs.
