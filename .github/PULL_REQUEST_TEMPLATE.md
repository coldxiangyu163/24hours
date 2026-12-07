## Summary

Briefly describe the problem solved and the scope of changes.

## Key Changes

- ...

## Verification

- [ ] `pnpm typecheck` passes across all 5 packages
- [ ] `pnpm test` passes (and `pnpm test:win` if Windows-relevant paths changed)
- [ ] `pnpm build` passes across all 5 packages
- [ ] Tests use isolated ephemeral daemons (`port: 0`, `dbPath: ':memory:'`) and never touch `127.0.0.1:24042`

## Checklist

- [ ] UI text changes update both `en` and `zh-CN` dictionaries symmetrically in `packages/renderer/src/i18n/`
- [ ] `24h` CLI changes update `skills/24hours/SKILL.md` and `packages/cli/test/cli.test.ts` in the same commit
- [ ] Cross-platform parity (Linux, macOS, Windows) is preserved; genuine OS adaptations are isolated cleanly
- [ ] Security boundaries preserved (managed-pane `git push` / `24h tasks pr` isolation, fail-closed `repoConfigTrusted`, SHA-bound Merge Gate)
