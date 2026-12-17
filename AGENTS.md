# Prune — Agent Guide

Prune is a Linux system maintenance desktop utility built with **Electrobun 2.0.8** (Bun main process + WebKitGTK webview), **React 18**, **Tailwind CSS v4**, **Vite 7**, and **strict TypeScript**.

## Verification Commands

Run these after every meaningful change:

- `bun run check` — runs typecheck, Biome lint/format check, architectural boundary check, and all unit tests.
- `bun run typecheck` — `tsc --noEmit`
- `bun run lint` / `bun run lint:fix` — Biome checks across `src/`, `ops/`, and root `.ts` files.
- `bun run boundaries` — enforces layer and cross-domain import boundaries via `ops/scripts/check-boundaries.ts`.
- `bun run test` — runs colocated `*.test.ts` unit tests with mocked OS adapters.
- `bun run build:web` — verifies Vite frontend bundle compiles cleanly.
- `bun run dev` / `bun run dev:hmr` — launches the Electrobun desktop app (`bunx electrobun dev --watch`).

## Directory Map

- `src/shared/` — Process-neutral RPC schemas, DTOs, and error codes (`#shared/*`). **Zero** Bun, Node, or DOM imports.
- `src/bun/` — Electrobun main process (`electrobun/main`):
  - `src/bun/platform/` — Stateless cross-cutting Linux primitives (`exec.ts`, `distro.ts`, `mounts.ts`, `logger.ts`).
  - `src/bun/engine/` — Stateful backend core (`index.ts` barrel, `db.ts`, `migrations/`, `jobs.ts`, `event-bus.ts`, `privilege-session.ts`).
  - `src/bun/domains/` — Self-contained vertical feature slices (`storage`, `cleaner`, `telemetry`, `updates`, `firmware-drivers`, `overview`).
- `src/mainview/` — React + Tailwind UI (`electrobun/view`):
  - `src/mainview/shared-ui/` — Reusable UI primitives and app shell.
  - `src/mainview/features/` — 1:1 vertical mirror of backend domains.
- `ops/polkit/` & `ops/helper/` & `ops/scripts/` — Polkit policy, Python 3 stdlib NDJSON privileged helper, and boundary/repo scripts.
- `docs/architecture/` — Static system reference (`overview.md`, `rpc-contracts.md`, `linux-privileges.md`).
- `docs/decisions/` — Architectural Decision Records (ADRs).
- `docs/plans/` — Design documents and implementation plans.

## Architectural Boundaries (Enforced by `bun run boundaries`)

1. `src/shared/**` must **never** import from `src/bun/**`, `src/mainview/**`, `electrobun/main`, `electrobun/view`, `node:*`, or `bun`.
2. `src/mainview/**` must **never** import from `src/bun/**`, `electrobun/main`, `electrobun/bun`, or `node:*`. Communicate with the backend solely via `#shared/rpc.ts` and `src/mainview/rpc-client.ts`.
3. `src/bun/**` must **never** import from `src/mainview/**` or `electrobun/view`.
4. `src/bun/platform/**` must **never** import from `src/bun/engine/**` or `src/bun/domains/**`, and `src/bun/engine/**` must **never** import from `src/bun/domains/**`.
5. Domain slices under `src/bun/domains/<slice>/` must **never** import private modules of `#bun/engine/*` (only `#bun/engine/index.ts`), and must **never** import sibling domains—except `overview`, which may import sibling public `index.ts` barrels only.
6. Frontend slices under `src/mainview/features/<slice>/` must **never** import internals of sibling feature slices.

## Canonical Pattern & Conventions

- **Electrobun is NOT Electron:** Use `electrobun/main` (Bun) and `electrobun/view` (Webview). Never introduce Electron APIs.
- **Canonical Backend Slice:** Follow `src/bun/domains/storage/` (`index.ts`, `types.ts`, `service.ts`, `adapters/`, `storage.test.ts`).
- **No Global `utils/` or `helpers/` Dumps:** Keep slice-specific logic inside that slice. Only promote genuinely cross-cutting Linux runtime primitives to `src/bun/platform/`.
- **Privilege Safety:** Never construct shell strings from UI inputs (`sh -c`). All OS commands pass explicit `string[]` argv arrays through `CommandRunner` (`src/bun/platform/exec.ts`), and privileged operations go through the Python 3 NDJSON helper (`ops/helper/prune_helper_core.py`, installed at `/usr/lib/prune/`) via `pkexec`.
