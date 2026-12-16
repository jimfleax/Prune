# Backend Domain Slices (`src/bun/domains/`)

Each directory here is a self-contained vertical slice for one Prune capability (`storage`, `cleaner`, `telemetry`, `updates`, `firmware-drivers`, `overview`).

## Required Slice Structure

```text
<domain>/
├── index.ts          # Public barrel: exports create<Domain>Slice + create<Domain>Handlers + public types
├── types.ts          # Internal interfaces (e.g., Provider/Adapter ports)
├── service.ts        # Pure orchestration & domain logic (no direct Bun.spawn or fs calls)
├── adapters/         # Linux CLI / /proc / /sys / pkexec implementations
└── <domain>.test.ts  # Unit tests using mocked adapter ports (must run unprivileged)
```

## Barrel Contract (`index.ts`)

- Export `create<Domain>Slice(deps)` constructing the domain service from `#bun/engine/index.ts`, `CommandRunner`, and injected test environments.
- Export `create<Domain>Handlers(service, ...)` returning `PruneRequestHandlers<...>` (from `#shared/rpc.ts`) wired directly to service methods and normalized via `ok` / `toRpcError` from `#shared/errors.ts`.
- Keep all domain RPC mapping inside the slice barrel so `src/bun/runtime.ts` composes handlers without per-method boilerplate.
- Never import `electrobun/main`, `electrobun/bun`, or private `#bun/engine/*` / `../engine/*` modules.

## Rules

- **Dependency Inversion:** `service.ts` must accept `CommandRunner` or domain adapter interfaces via constructor/factory injection so unit tests never execute real package managers or mutate the host system.
- **Typed Failures:** Catch OS/spawn errors in adapters or `platform/exec.ts` and return/throw normalized `AppError` values from `#shared/errors.ts`.
- **Two-Phase Destructive Actions:** Any slice that deletes files or modifies system state (`cleaner`, `updates`, `firmware-drivers`) must expose a read-only `preview`/`plan` method separately from `apply`/`execute`.
- **Distro Agnosticism:** Multi-distro features (`updates`) define a single provider contract in `types.ts` and implement distro/format-specific adapters (`dnf.ts`, `apt.ts`, `pacman.ts`, `flatpak.ts`) selected via `platform/distro.ts`.
- **Cross-Domain Composition:** Only `overview` may import sibling domain public barrels (`#bun/domains/*/index.ts`).
