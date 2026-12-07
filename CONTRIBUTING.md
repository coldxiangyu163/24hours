# Contributing to 24hours

## Local development

- Node.js 24 or newer. Use `nvm use` to select the version pinned in [`.nvmrc`](.nvmrc).
- pnpm 10.26.0 or newer for `allowBuilds` in `pnpm-workspace.yaml`, which allows `node-pty` to compile. Use pnpm 12.11.2 to match CI and the current lockfile.
- Git on `PATH`.

From the repository root, install dependencies and build the workspace.

```sh
pnpm install
pnpm build
```

- `pnpm dev` starts the daemon and Electron in development mode.
- `pnpm start` launches the compiled daemon and Electron in the foreground.
- `pnpm app:start` launches the compiled app through the Bash lifecycle script and detaches by default.

## Required checks

Run the full five-package gate before committing or opening a pull request.

```sh
pnpm typecheck && pnpm test && pnpm build
```

For tests and browser QA that need a daemon, start an isolated loopback daemon with `port: 0`, `dbPath: ':memory:'`, and a temporary `dataDir`. Clean up the instance you started. Keep tests and QA away from the running host daemon at `127.0.0.1:24042` and its Electron window. Task commits and merges stay local. Only humans may run `git push`, with explicit authorization.

## Renderer and CLI changes

- Update both English (`en`) and Simplified Chinese (`zh-CN`) dictionaries in [`packages/renderer/src/i18n/`](packages/renderer/src/i18n/) when adding or changing renderer text.
- Update the [canonical `24h` skill](skills/24hours/SKILL.md) and [CLI tests](packages/cli/test/cli.test.ts) in the same commit as any `24h` command, flag, or behavior change. The bundled and installed skill both use this source.

## Platform coverage

Linux has been verified end to end, and CI builds and tests Linux, macOS, and Windows across all five packages. Pull requests that expand manual end-to-end verification and native desktop integrations on macOS and Windows are welcome.

## Security & Release Notes

- Report security vulnerabilities privately following [SECURITY.md](SECURITY.md).
- Release history is tracked in [CHANGELOG.md](CHANGELOG.md).

## License

24hours is available under the [MIT License](LICENSE).
