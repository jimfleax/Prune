# Mainview UI (`src/mainview/`)

React 18 + Tailwind CSS v4 frontend running inside Electrobun's WebKitGTK webview (`electrobun/view`).

## Rules

- **Strict Process Separation:** Never import from `#bun/*`, `electrobun/main`, `node:*`, or `bun`. Use `#mainview/rpc-client.ts` and `#shared/*` types.
- **Feature Mirroring:** Place feature views, hooks, and UI tests inside `src/mainview/features/<domain>/` matching `src/bun/domains/<domain>/`.
- **Shared Primitives:** Put generic layout, theme tokens, confirmation dialogs, and log/progress drawers in `src/mainview/shared-ui/`.
- **WebKitGTK Awareness:** Avoid Chromium-only CSS/APIs without fallback unless `bundleCEF` is explicitly enabled in `electrobun.config.ts`.
