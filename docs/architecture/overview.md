# Prune Architecture Overview

Prune is a native Linux desktop maintenance application built on **Electrobun 2.0.8** (Bun main process + WebKitGTK renderer) using **Vertical Feature Slices** with **Hexagonal OS Adapters**.

## Process Topology

```text
+-----------------------------------+       Typed RPC        +---------------------------------------+
|  WebKitGTK Webview (src/mainview) | <====================> |  Bun Main Process (src/bun)           |
|  - React 18 + Tailwind v4         |   src/shared/rpc.ts    |  - BrowserWindow & Tray lifecycle     |
|  - Feature views (features/*)     |   (requests + msgs)    |  - BackendRuntime + Engine core       |
|  - Electroview RPC client         |                        |  - Domain slices (domains/*)          |
+-----------------------------------+                        |  - OS adapters -> /proc, /sys, CLI    |
                                                             +---------------------------------------+
                                                                                |
                                                                                v (privileged ops only)
                                                             +---------------------------------------+
                                                             |  pkexec + /usr/lib/prune/             |
                                                             |  prune-helper-{session,firmware}      |
                                                             |  NDJSON stdio (ops/helper/*)          |
                                                             |  ops/polkit/dev.prune.linux.policy    |
                                                             +---------------------------------------+
```

## Domains
1. **Overview (`overview`)**: Aggregates sibling domain public barrels (`index.ts`), `statfsSync` disk-free checks, and network probing to power Smart Scan and One-Tap Optimize workflows.
2. **Storage (`storage`)**: Mount classification via `/proc/self/mountinfo` (`src/bun/platform/mounts.ts`), canonicalized `readdir` + `lstat` directory traversal (`src/bun/domains/storage/scanner.ts`), large-file discovery, `TrashService` staging, `btrfs_subvolume_list` inspection via `PrivilegeSessionManager`, and `xdg-open` reveal via `launchDetached`.
3. **Cleaner (`cleaner`)**: Two-phase (preview -> confirm -> apply) cleanup for user caches, thumbnails, browser lock detection via `/proc`, `journalctl --disk-usage` inspection, and privileged `journal_vacuum`, `pkg_clean_cache`, `pkg_remove_orphans`, `flatpak_unused_system`, and `coredump_clean` actions.
4. **Telemetry (`telemetry`)**: Cadence-driven sampling of CPU, memory, swap, PSI, disk I/O, network throughput, process metrics, and thermal/fan sensors via `/proc` and `/sys` probes, plus systemd/journal health via `systemctl --failed`, `systemd-analyze`, and `journalctl --disk-usage` (`src/bun/domains/telemetry/probes.ts`, `src/bun/domains/telemetry/service.ts`).
5. **Updates (`updates`)**: Unified check/apply orchestration across `dnf`/`dnf5`, `apt`, `pacman`, and `flatpak`, using `CommandRunner` for unprivileged checks, `statfsSync` space guards, and `PrivilegeSessionManager` for `pkg_upgrade` and `snapper`/`timeshift` pre/post snapshots.
6. **Firmware & Drivers (`firmware-drivers`)**: `fwupdmgr get-updates --json` update discovery via `CommandRunner`, PCI driver inspection via `/sys/bus/pci/devices/*/uevent`, power/Secure Boot probes via `/sys/class/power_supply` and `/sys/firmware/efi/efivars` (`src/bun/domains/firmware-drivers/service.ts`), and firmware-scoped `fwupd_refresh` / `fwupd_update` via `PrivilegeSessionManager`.
