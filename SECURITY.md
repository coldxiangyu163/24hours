# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or pull requests.

Instead, report vulnerabilities privately through GitHub's **Security → Report a vulnerability** (Private Security Advisory) workflow on this repository. Include:

- Affected component (`@24hours/daemon`, `@24hours/cli`, `@24hours/renderer`, `@24hours/electron`, or `@24hours/shared`)
- Reproduction steps, proof of concept, or affected HTTP/WebSocket route
- Operating system, Node.js version, and whether the daemon is running on loopback or exposed remotely
- Potential impact and any suggested mitigation

We aim to acknowledge reports within **72 hours** and coordinate disclosure once a fix is verified.

## Security Model & Hard Boundaries

24hours is designed as a **local-first** autonomous workbench with fail-closed security defaults:

1. **Managed-pane `git push` & PR export isolation**:
   - `blockGitPush` defaults to `true`, blocking remote `git push` inside managed panes via the daemon Git shim.
   - `24h tasks pr` and `POST /api/workspaces/:id/tasks/:taskId/export-pr` are permanently forbidden from any managed pane (including Dev, Review, and Advisor) at both CLI and daemon API layers.
2. **Untrusted repository blueprint protection (`repoConfigTrusted`)**:
   - Repository-defined `<repo>/.24hours/workspace.json` files default to `repoConfigTrusted: false`.
   - Executable or privileged fields (`verifyCommands`, `patrols`, `worktreeSetupCommand`, pane `command`/`args`/`env`/`systemPrompt`/`cwd`/`autoApprove`, `blockGitPush: false`, `mergeAuthority` escalation, `autoStartPanes`, and `advisorWatchdogEnabled: true`) remain inactive until explicitly trusted by a human.
3. **Remote daemon & opt-in Web UI hardening**:
   - By default, the daemon binds to `127.0.0.1:24042` and disables static Web UI (`404 WEB_UI_DISABLED`).
   - Non-loopback binds with `TWENTYFOUR_ENABLE_WEB_UI=1` fail closed unless `TWENTYFOUR_AUTH_TOKEN` is set.
   - Query-string tokens (`?token=`) are rejected on `/api/*` and `/ws`; browser sessions use opaque `HttpOnly; SameSite=Strict` cookies, CSRF origin validation, short-lived single-use WebSocket tickets, and strict security headers (see [`docs/architecture-notes.md`](docs/architecture-notes.md#remote-hosted-web-ui-opt-in)).
4. **Outbound webhooks & workspace file browsing**:
   - Outbound webhooks default to blocking private/loopback targets unless explicitly opted in, and never echo saved secrets back to clients.
   - Workspace file browsing validates canonical paths inside the workspace root and blocks `.git` and symlink escapes across Linux, macOS, and Windows.
