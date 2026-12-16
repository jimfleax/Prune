# Prune Linux Packaging

## Traditional Packaged Releases (Zero-Prompt End-User UX)

Packaged releases (`RPM`, `DEB`, and Arch `PKGBUILD`) install the four privileged
helper and Polkit policy files with strict `root:root` ownership and `0755`/`0644`
permissions at package-install time alongside the Electrobun runtime:

- `/usr/lib/prune/prune-helper-session` (`0755 root:root`)
- `/usr/lib/prune/prune-helper-firmware` (`0755 root:root`)
- `/usr/lib/prune/prune_helper_core.py` (`0644 root:root`)
- `/usr/share/polkit-1/actions/dev.prune.linux.policy` (`0644 root:root`)

Build the stable Linux app bundle first with `bun run build`, then package using
the corresponding distro spec:

- **Fedora / RHEL:** `ops/packaging/rpm/prune.spec`
- **Ubuntu / Debian:** `ops/packaging/debian/{control,rules}`
- **Arch Linux:** `ops/packaging/arch/PKGBUILD`

## Development / Unpacked Runs

When running from source (`bun run dev` / `bun run start`) or an unpacked dev build,
Prune detects missing or stale `/usr/lib/prune/` files via SHA-256 verification and
provides an explicit one-click **"Enable Privileged Helper"** setup modal powered by
`pkexec /usr/bin/python3 -I -` (verified against the embedded assets).
