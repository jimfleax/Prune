<div align="center">
  <img src="src/mainview/public/icons/icon-152.png" alt="Prune Logo" width="112" height="112" />
  <h1>Prune</h1>
  <p><strong>A sleek Linux system maintenance desktop utility.</strong></p>

  <p>
    <img src="https://img.shields.io/badge/OS-Linux-FCC624?style=flat-square&logo=linux&logoColor=black" alt="Linux" />
    <img src="https://img.shields.io/badge/Runtime-Electrobun_2.0-000000?style=flat-square" alt="Electrobun" />
    <img src="https://img.shields.io/badge/UI-React_18-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React 18" />
    <img src="https://img.shields.io/badge/Styling-Tailwind_CSS_v4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white" alt="Tailwind CSS v4" />
    <img src="https://img.shields.io/badge/Language-TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  </p>
</div>

---

## Overview

**Prune** brings disk analysis, safe cache cleaning, live hardware telemetry, package updates, and firmware management together into a single native-feeling Linux desktop app. Built with **Electrobun** (Bun + WebKitGTK) and **React 18**, it keeps privileged operations isolated behind Polkit so everyday maintenance stays fast and predictable.

## Features

- **Overview & One-Tap Optimize** — At-a-glance system health summary with a guided one-tap optimization workflow.
- **Storage Explorer** — Interactive disk usage treemap across mounted filesystems with safe trash staging.
- **System Cleaner** — Preview and clean user caches, thumbnails, logs, and browser-locked targets.
- **Live Telemetry** — Real-time CPU, memory, disk I/O, network, and thermal monitoring.
- **Package Updates** — Check and apply native Linux package manager and Flatpak updates.
- **Firmware & Drivers** — Inspect PCI drivers and apply `fwupdmgr` firmware updates with AC power checks.
- **Trash & History** — Review staged items and maintenance history with restore and purge controls.

## Project Structure

```text
Prune/
├── src/
│   ├── shared/          # Shared RPC contracts, error types, and DTO schemas
│   ├── bun/             # Electrobun main process (platform probes, engine, domain services)
│   └── mainview/        # React 18 + Tailwind CSS v4 desktop UI
├── ops/                 # Polkit policy, Python 3 privileged helper, and boundary scripts
├── docs/                # Architecture, RPC, and component documentation
├── LOCAL_SETUP_ENV.md   # Prerequisites, environment setup, and run commands
└── CONTRIBUTOR_GUIDE.md # Onboarding, conventions, and testing workflow
```

## Quick Start

```bash
# Install dependencies
bun install

# Launch the desktop app in development mode
bun run dev

# Run typecheck, lint, boundary checks, and unit tests
bun run check

# Build for production
bun run build
```

## Documentation

- [Contributor Guide](./CONTRIBUTOR_GUIDE.md) — Project tour, conventions, and testing
- [Local Setup & Environment](./LOCAL_SETUP_ENV.md) — Prerequisites and development commands
- [Technical Docs Index](./docs/README.md) — Architecture, RPC mapping, and component catalog
