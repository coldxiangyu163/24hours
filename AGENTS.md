# 24hours Engineering Handbook (`AGENTS.md`)

Guide for human contributors and autonomous agents (including `24hours` self-hosting on this repository).

## Monorepo Architecture

- `packages/shared` — Shared domain types, API route/schema contracts, validation helpers, constants, and CLI presets (`@24hours/shared`). Must build before downstream typechecks/tests (`pnpm typecheck` and `pnpm test` handle this automatically).
- `packages/daemon` — Local-first HTTP + WebSocket daemon, SQLite store (`node:sqlite`), `node-pty` pane manager, Git worktree/diff/merge-gate manager, orchestrator, and 0-token patrol engine.
- `packages/cli` — `24h` pane-native & external automation CLI (`packages/cli/dist/index.js`).
- `packages/renderer` — React + Tailwind CSS v4 + Zustand + xterm.js desktop/web UI with zero-dependency strongly-typed `zh-CN` / `en` i18n.
- `packages/electron` — Electron desktop shell wrapping the local daemon, tray behavior, and conflict-free desktop shortcuts.
- `skills/24hours/SKILL.md` — Canonical single-source-of-truth Agent Skill bundled and installed by `24h skill install`.

## Standard Verification Gate

Always run the full 5-package verification gate before committing or handing off for review:

```bash
pnpm typecheck && pnpm test && pnpm build
```

- `pnpm typecheck` builds `@24hours/shared` and `@24hours/daemon`, then runs `tsc --noEmit` across all 5 packages.
- `pnpm test` builds `@24hours/shared` and runs the full Vitest suite across `shared`, `daemon`, `cli`, `renderer`, and `electron`.
- `pnpm build` compiles all 5 packages (`shared`, `daemon`, `cli`, `renderer`, `electron`).

## Proportional Effort（按比例投入）

Match implementation, test, and review effort to change risk. For low-risk lightweight tasks (static assets/icons, copy/i18n tweaks, docs/prompts, or small styling edits):

- **Minimal safe diff & tests**: Reuse existing files and test suites with the minimum necessary assertions; avoid hundreds of lines of boilerplate tests, pixel-level vector reverse-engineering when a finished bitmap exists, or pointless heavyweight environment/browser replays.
- **Fast read-only review**: Reviewers perform a direct, concise check of the diff and verification evidence without spawning multiple subagents or heavyweight end-to-end rehearsals.
- **Hard guardrails remain unchanged**: Always run the full 5-package verification gate (`pnpm typecheck && pnpm test && pnpm build`), work strictly inside the isolated task worktree, never touch the host `24hours` process, and never run `git push`.

## Cross-Platform Parity & OS Adaptation（三端一致与原生差异适配）

`24hours` is a multi-platform desktop/web workbench supporting **Linux**, **macOS**, and **Windows**. Keep product behavior and architecture unified while isolating genuine OS differences:

- **Default to three-platform parity**: Features, information hierarchy, component structure, divider alignment, spacing rhythm, themes, and interaction semantics MUST stay consistent across Linux, macOS, and Windows. Never invent divergent layouts for a single OS without an explicit native constraint.
- **Isolate intentional OS adaptations**: Limit platform-specific branches to genuine OS differences — window chrome & system button insets (macOS `hiddenInset` traffic lights/Dock squircle, Windows `titleBarOverlay` & overlay offsets, Linux native window decorations), modifier shortcuts (`Cmd` vs `Ctrl` without breaking PTY control keys), font/DPI rendering (e.g. Windows ClearType & symbol fallbacks), filesystem/path/PTY/shell runtime (`conpty`/`git.exe` shim, macOS `spawn-helper`/short tmpdir, Linux `/proc`), and tray/clipboard/file-picker behavior. Centralize adaptations in dedicated platform modules (`windowChrome.ts`, `windowAppearance.ts`, `shortcuts.ts`, `platform.ts`) rather than scattering ad-hoc `isMac`/`isWindows` checks across UI components.
- **Verify all three platforms**: Whenever changing shell chrome, sidebar, topbar, shortcuts, terminal rendering, or path/PTY logic, cover `linux`, `darwin`, and `win32` states in tests/checks so fixing one OS never regresses another.

## Design System（设计规范）

- Before changing renderer UI, read [`docs/design-system.md`](docs/design-system.md): tokens, focus rules, component contracts, and acceptance.
- Use the shared components in `packages/renderer/src/components/ui/` (e.g. `Button` with `variant` / `size`) instead of hand-writing control styles; `className` on them is for placement only. `packages/renderer/test/design-system.test.ts` enforces this.
- Preview components across all themes and UI font sizes at `http://localhost:5173/design/` (dev server only, never bundled).

## Self-Hosting & Safety Guardrails

1. **NEVER touch the host `24hours` process**:
   - Do **not** kill, stop, restart, or send destructive API requests to the host daemon running on `127.0.0.1:24042` or the host Electron window.
   - All tests and browser QA scripts MUST spawn an isolated ephemeral daemon (`port: 0`, `dbPath: ':memory:'`, temp `dataDir`) and clean it up on exit.
2. **NEVER run `git push`**:
   - Commits and merges stay strictly local (`24hours` Merge Gate is local-only). Pushing to remote repositories is exclusively a human action.
3. **Fresh Git worktree bootstrap**:
   - Inside a new Git worktree that lacks `node_modules`, run:
     ```bash
     pnpm install --offline --frozen-lockfile
     ```
     (falling back to `pnpm install --frozen-lockfile` if needed) before running `pnpm typecheck && pnpm test && pnpm build`.
4. **Symmetric bilingual i18n (`en` + `zh-CN`)**:
   - Whenever adding or modifying user-facing UI text in `packages/renderer`, update **both** `en` and `zh-CN` dictionaries in `packages/renderer/src/i18n/` symmetrically. TypeScript enforces 100% key parity.
5. **CLI & Skill single source of truth**:
   - Whenever adding or changing `24h` CLI commands, flags, or behaviors in `packages/cli`, update `skills/24hours/SKILL.md` and `packages/cli/test/cli.test.ts` in the same commit.
6. **Keep `24h` & Skill synced locally (when requested)**:
   - `pnpm install:cli` links `~/.local/bin/24h` → `packages/cli/dist/index.js`.
   - `pnpm install:skill` symlinks `skills/24hours` into detected local agent skill directories.
