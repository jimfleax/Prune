# Linux Privilege & Security Model

Prune follows a **least-privilege** architecture: the Electrobun desktop app runs as the unprivileged user session and never runs continuously as `root`.

## Unprivileged Operations (Direct in Bun Process)
- Reading `/proc/self/mountinfo`, `/proc/*`, `/sys/class/hwmon/*`, `/sys/class/power_supply/*`, `/sys/bus/pci/devices/*`, and `/sys/firmware/efi/efivars`
- Scanning user-accessible trees (`readdir` + `lstat`, `statfsSync`) and staging user files via `TrashService`
- Checking available updates and hardware state via explicit-argv `CommandRunner` (`src/bun/platform/exec.ts`), e.g. `dnf`/`dnf5`, `apt`, `checkupdates`, `flatpak`, `fwupdmgr`, `journalctl --disk-usage`

## Privileged Operations (`pkexec` + NDJSON Helpers)
Actions requiring root privileges (package upgrades, journal vacuuming, system cache/orphan/coredump cleanup, Btrfs subvolume listing, snapshots, and `fwupdmgr` refresh/updates) must:
1. Validate structured parameters in the Bun domain service and enforce `HelperActionMap` contracts in `src/bun/engine/privilege-session.ts`.
2. Escalate solely via `pkexec` (`createSubprocessTransport`) to the root-owned allow-listed helpers installed at `/usr/lib/prune/prune-helper-session` (`session` scope) or `/usr/lib/prune/prune-helper-firmware` (`firmware` scope), backed by `/usr/lib/prune/prune_helper_core.py` (sources in `ops/helper/*`) and scoped by `/usr/share/polkit-1/actions/dev.prune.linux.policy` (`ops/polkit/dev.prune.linux.policy`).
3. Install or update helper assets via `installPrivilegedHelper` (`HELPER_INSTALLER_ARGV` + `ops/helper/prune_helper_installer.py`) verified with `root:root` ownership, strict permissions, and SHA-256 digests (`src/bun/platform/helper-assets.ts`).
4. Never pass shell strings (`sh -c`) or unvalidated paths across `pkexec`.
5. Map Polkit and helper failures to `PruneErrorCode` values (`src/shared/errors.ts`), including `PolkitDenied` (exit code `126`), `AgentMissing` (exit code `127` / missing agent), `HelperNotInstalled`, `ImmutableOs`, `CommitGuarded`, and `CommandFailed`.
