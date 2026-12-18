# Local Setup & Environment Guide

## Prerequisites

- **OS:** Linux (WebKitGTK + Polkit / `pkexec` environment)
- **Bun:** v1.4+ (`bun --version`)
- **Python 3:** Stdlib only (used by `ops/helper/prune_helper_core.py` for privileged operations)
- **Git**

## Clone & Install

```bash
git clone <YOUR_REPO_URL>
cd Prune
bun install
```

## Environment Variables

Prune is a local desktop utility and does not require cloud API keys or external database credentials. Optional runtime/build variables use placeholder defaults:

| Variable | Description | Example Value | Where to Obtain |
| --- | --- | --- | --- |
| `PRUNE_DATA_DIR` | Override SQLite & trash staging directory | `/tmp/prune-dev-data` | Optional; defaults to XDG data dir |
| `ELECTROBUN_ENV` | Electrobun build environment (`dev` or `stable`) | `dev` | Set automatically by `package.json` scripts |

## Running the Project

- **Development (watch mode):**
  ```bash
  bun run dev
  ```
- **Development with Vite HMR:**
  ```bash
  bun run dev:hmr
  ```
- **Start without watch:**
  ```bash
  bun run start
  ```

## Verification & Quality Checks

Run the full verification suite after any change:

```bash
bun run check
```

Individual checks:
- `bun run typecheck` — Strict TypeScript check (`tsc --noEmit`)
- `bun run lint` — Biome lint & format check (`bun run lint:fix` to auto-fix)
- `bun run boundaries` — Architectural layer & domain import check (`ops/scripts/check-boundaries.ts`)
- `bun run test` — Unit & sandboxed integration tests (`bun test src`)

## Build for Production

```bash
bun run build
```

To verify only the Vite frontend bundle:

```bash
bun run build:web
```

## Common Issues

- **Privileged helper not installed:** Privileged actions (package updates, journal vacuum, firmware updates) require `/usr/lib/prune/prune_helper_core.py` and Polkit policy. You can install it from the app's **Settings** or **PermissionGate** prompt, or run unprivileged features (storage scan, user cache cleaning, telemetry) without it.
- **Boundary check failure:** Ensure `src/shared/` has zero `bun`/`node:*`/DOM imports, `src/mainview/` never imports `src/bun/`, and backend domains only import `#bun/engine/index.ts` (never private engine modules or sibling domains).
