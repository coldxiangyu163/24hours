# 24hours architecture notes

[English README](../README.md) · [简体中文 README](../README.zh-CN.md)

## Worktrees and review

The Kanban states are `inbox`, `active`, `review`, `ready`, and `done`. Archiving sets a separate filter flag. Git worktrees isolate task changes. Workspaces can run configured verification commands in the task worktree, and the local Merge Gate requires approval of the inspected SHA according to the workspace’s merge authority. Running `git push` is a human action.

Tracked pane handoffs use a bounded review loop (`maxReviewRounds = 2` by default) that can escalate to Advisor. The Draft Shield protects human input with `draftWaitMs = 15000` by default.

- In `advisor_synthesizes`, the daemon sends a summary to Advisor when every Review pane approves the same SHA in the same round. Change requests and escalations can reach Advisor immediately. A reviewer’s existing vote stays associated with its round when another pane receives a new dispatch. A first vote on the SHA can complete the active round after a failed dispatch. Advisor can rule before reviewers report. Approval retries use delivery receipts keyed to the exact decisions and summaries.
- Advisor decides when a task is ready in `advisor_synthesizes`. An Advisor `review_approved` handoff records the completed round and, for Git tasks, the current commit. A reviewer can use `review_approved` to report a vote to Advisor.
- In `dual_consensus`, every Review pane must approve the current round. For Git tasks, each vote must also match the task branch HEAD. A Review pane can return feedback to Dev for its dispatched round after another pane has completed that round.
- A late approval preserves a valid Advisor decision for the current round and task HEAD. The daemon keeps approval for an older commit on a bound task or for a completed task in review history, preserving task status and the last effective verdict. Approval notices for completed tasks preserve the recipient’s active task and working directory.

## Development orders, evidence and recovery

The [order protocol](../examples/studio/README.md) is an optional workflow over a normal task and its registered Git worktree. Ordinary cards keep their existing routing. A managed card has a protected `metadata.deliveryOrderId`. The compact list projects just that reference, so a second coordinator can recognize an existing assignment without retrieving the full description or metadata.

| Boundary | Durable state and invariant |
| --- | --- |
| Intake | The business ID is unique across the daemon. Creating the order, card and intake fact is one SQLite transaction. A repeat of the normalized contract returns the original record. Deleting the card retains its reservation until the workspace is removed. |
| Plans | A plan reserves step IDs together, rejects cyclic or ambiguous scopes, and creates at most one active step at a time. A child starts from the previous local merge result. A different target, team or configured policy stops advancement. Automatic continuation requires explicit opt-in and a matching merge event. Restart and resume do not trigger a new assignment. |
| Delivery | Each attempt binds a developer and designated reviewers to pane IDs and startup configuration fingerprints. The PTY checks the actual launched client. Work orders use explicit receipt commands, so terminal silence cannot trigger a fallback resend. An interrupted write is uncertain. |
| Execution | The authenticated owner must acknowledge the current attempt and submit a full commit ID. Git validates the registered checkout, branch, target, ancestry, clean tree, complete file diff and intermediate history. A new commit with an already rejected tree cannot create another check or review round. Removing an out-of-scope intermediate commit can legitimately preserve the final tree. |
| Evidence | Only workspace verification commands run. Optional metrics require a failing control observation before dispatch, distinct frozen test paths, a successful candidate check and a value meeting the threshold. The public receipt omits raw command output and startup fingerprints. |
| Review | An independent vote is stored under the task, attempt and reviewer identity. A single-policy workspace still waits for every requested reviewer. Multi-seat Advisor synthesis requires an explicit Advisor and follows all independent approvals. Disagreement leads to repair. An Advisor cannot bypass a negative independent vote. |
| Publication | The local Merge Gate rechecks order evidence during preview and before moving the target ref. A pending merge finalization is reported as unknown. Finalization stores the merge event and version-alignment fact in the task transaction. The accepted candidate and the integrated commit remain distinct. |
| Repair | A retry names a previous attempt and requires a reason. A moved checkout additionally requires its current full HEAD. Unsettled writes block replacement. One lost review request may be replaced by handoff ID without touching other votes. At the limit a human can archive the task or grant one extra attempt. The workspace default stays unchanged. |

### Local projections and data boundaries

- Schema revisions 29–35 add order records, plan reservations, pane profiles, project notes, patrol holds, digest indexes and delivery facts. The vote timestamp index includes embedded historical verdicts even when an old task has no review events.
- `GET /api/workspaces/{id}/delivery?hours=24` reads up to 40 open orders, eight plans and 40 recent merges. It includes local risks, notes, patrol evidence and resource advice. The range can also be 168 hours. Live decisions are independent of the historical time range. The ordinary outbound digest does not acquire the new risk notes.
- `GET /api/workspaces/{id}/delivery/records?kind=orders` also accepts `kind=plans`, a literal `q` and an optional `before` business ID from the previous response's `next`. This reads eight items per page in reverse intake order, separately from the overview window. A plan search accepts an exact step ID even before that step has a task. The workspace and record kind must match the cursor. Reading records never dispatches work.
- `GET /api/workspaces/{id}/delivery/audit?hours=168` returns local event counts and up to 80 facts per page. Use `issues=true` for flagged events. A returned `nextCursor` goes into `cursor` on the same workspace, window and filter. The cursor fixes the window end, the newest included event ID and the last displayed entry. Handoff outcomes are still read live. The journal stores identifiers, timing, delivery starts and version evidence. It does not store role credentials, raw prompts, test output or note text. A repeated write start is a signal to investigate. The service cannot measure external model execution or human intervention outside the workbench.
- `delivery:updated` is a scoped invalidation carrying a workspace, topic and timestamp. Connected clients reload the authenticated projection. The UI cancels obsolete reads when switching targets and guards profile writes by revision. Startup preferences are device-local and scoped by host and workspace.
- Before a merge or squash, the temporary index must match its base even if a checkout hook generated files. Work orders must also produce exactly the tree recorded at submission. Merge receipts preserve this tree in `checks.treeSha`. The daemon checks older receipts against the original Git objects where available. A missing tree or a mismatch blocks further acceptance without erasing the recorded merge. Local changes include untracked files even when a user's Git display settings hide them.
- Plan intake reserves all business IDs and persists the first task, order and intake fact in a single SQLite transaction. The creator alone starts checkout preparation after commit. Parallel callers can observe work in progress, but they always receive the same first task. If a matching operation claims the lane during a preview read, the daemon checks the full stored contract before returning the existing receipt. A different assignment still invalidates the preview.
- Plan pause and resume advance a persistent `controlVersion` in the plan record. The UI supplies `expectedControlVersion` for changes. The CLI can bind the same read with `--plan-version`. Existing callers can omit the precondition. Reads and repeated requests for the current pause state leave the version unchanged.
- A plan change during initial checkout preparation or baseline measurement holds the step before its first assignment. A fresh attempt ID invalidates earlier starts without consuming an attempt. Completed baselines stay bound to their input and dispatch requires a clean checkout. This boundary ends when the handoff is issued. Queued assignments, active work, reviews and explicit rework follow their existing rules. Preparation liveness exists only in memory. Interrupted dispatches still require inspection.
- `GET /api/workspaces/{id}/plans/{planId}/evidence` returns a `24hours.plan-evidence.v1` snapshot with the plan, issued order receipts and a separate observation of the local checkout. It checks both the revision of each order and the current plan controls. It retries a concurrent change once. A missing transport receipt prevents historical acceptance even when the merge event survives. The standalone checker takes the expected plan, workspace ID and branch from the caller. It reconstructs the integration sequence using each actual merge as the next input.
- `GET /api/workspaces/{id}/plans/{planId}/next` previews an eligible step at the integrated SHA. It returns the current participants, rules, checks, protected test identities, queue state and a stamp. The renderer supplies this stamp with the plan version when advancing. A change to the previewed inputs requires a new read. A confirmed waiting order stays unassigned if the previous task finishes during intake.
- During a plan change the window retains a scoped comparison record. Its contents are either the step ID and input SHA or the requested pause state and expected resulting control version. It contains no preview stamp. A matching plan read can confirm the result after a reload without replaying the operation.
- Intake previews only read Git objects for numerical criteria. A control that can be edited by an earlier plan step remains unpinned until that step starts. At dispatch, the actual base and every protected blob are verified in the registered checkout before any control command runs. One verification command may report multiple distinct metrics.
- Review, acceptance, merge and proof are distinct. Unknown, unavailable or mismatched evidence never becomes a passing check. A controlled checkout and scoped diff are guardrails on the delivery workflow. Running a trusted command in a worktree does not isolate arbitrary processes from the operating system.

## Feedback and adaptive decisions

A human can append feedback to an open task. A suggestion carries context. A requirement prevents local merge until a human or an authenticated Advisor records a conclusion and evidence for the current candidate commit. A new requirement takes a ready task back to review. Resolving it only restores readiness if the remaining checks also permit that transition. The bulk workspace read includes candidate refs for tasks with requirements, even before a verification run.

Saving and sending are separate actions. Sending feedback from the drawer creates a tracked `human_note` with the original task ID. The daemon attaches saved feedback. The renderer keeps unsaved text local and keeps resolution drafts separate by feedback ID. Only a user's explicit recheck can move a populated draft to a new commit.

The editor assigns a stable `clientRequestId` to a feedback submission. The daemon can return the existing entry without adding an event or demoting a task twice. A second intentional submission of the same text has a new ID. For a resolution, `expectedResolvedAt: null` means the entry was open when editing began. A timestamp identifies the answer being edited. The daemon checks this value as well as the Git HEAD. A conflicting answer returns `FEEDBACK_UPDATED`. An exact retry by the same actor is read-only.

For a review, `expectedVerdictRevision` refers to the latest vote by the selected reviewer. New votes have independent revision IDs. Existing votes use their timestamps as a fallback. A different reviewer can still submit a parallel vote. The renderer retains the text when the candidate, reviewer, or vote changes and requires a fresh choice of decision. Direct developer notifications can wait for idle or startup. The intended developer, role, adapter and assignment are checked before recording the review. The notification does not change the assignee.

### Review and merge receipts

SQLite migration 28 adds `review_receipts`, keyed by task and request ID. For requests with an ID, the daemon commits the verdict and its initial receipt in the same transaction. Notification runs afterward. The completed receipt references the handoff so a subsequent read sees its current delivery status. A process interruption between those steps leaves a saved verdict with an unconfirmed notification. Deleting the task releases its receipts.

The renderer sends the same ID in `clientRequestId` and the `Idempotency-Key` header. A repeated request with different content is a conflict. A read-only `GET /api/workspaces/:workspaceId/tasks/:taskId/review` with the header checks the previous result under the task review lock. A failed read keeps the editor in the unconfirmed state. Only a confirmed absence allows another submission. Earlier clients that omit the optional request ID and revision fields retain their previous review behavior.

The local merge event records the candidate, previous target, resulting commit, strategy, actor, and checks observed at publication. Task detail exposes `mergeReceipt` even when the event falls outside the recent history page. The result commit may differ from the candidate for a merge commit or squash. The renderer never compares the recorded review to the new merge commit. A lost HTTP response triggers a task detail read. Recovery requires matching task, candidate, target, strategy and recorded result. It performs no second Git write. Older events without check details show only the available facts.

In `adaptive` mode, an authenticated Advisor sets the review scope and verification requirement. The preview shows the rationale, candidate and target snapshot. A changed candidate or target requires a new decision. An explicit waiver cannot override task constraints or configured checks.

## Alerts and merge recovery

Entering Ready or receiving rework from Advisor clears prior review escalation alerts. Leaving Ready clears merge readiness alerts. Completing or explicitly archiving a task clears both in the same transaction as the task update. Task history retains late reviews and handoffs. Existing, unfinished, unarchived tasks can raise new review alerts. Deleting or transferring a task acknowledges all its alerts in the source workspace. Worktree cleanup warnings remain actionable after a merge.

If Git succeeds and saving the merge fails, reopen or refresh Merge Gate while the daemon is still running. The preview retains the original SHA and strategy so approval can finish saving the task status and alert acknowledgements.

## Task creation and transfer

**+ Task** in the top bar opens a dialog with a target workspace selector. **Transfer to another workspace** in the card or task details menu moves the task and its attachments to the destination inbox. Worktree changes, nonempty submodule directories, unmerged commits, terminal occupancy, and in-flight task operations can block transfer. Cleanup preserves checkouts and Git metadata referenced by task or handoff attachments. Deleting or transferring a task retires its number in the source workspace.

Interactive creation saves a task to the inbox first. Assignment to Dev advances the card through the daemon. Agent handoffs from the board request draft protection, idle delivery and queueing for stopped recipients. A queued receipt indicates work left to deliver. Selecting a pending card can reveal the target terminal without starting it. The renderer reserves Shell adapters for manual task handling. The actual PTY write also checks whether a generated prompt would reach a command interpreter. Direct terminal input has a separate path. A recipient selected for a batch keeps its workspace, pane ID, role and adapter through retries. The daemon checks the selected role and client before and after worktree preparation.

SQLite migration 27 stores `creation_request_id` on the task with a unique partial index per workspace. Lookup and task allocation share the same write transaction. A client can recover a lost reply with `GET /api/workspaces/:workspaceId/tasks/creation` and the original `Idempotency-Key`. Deletion releases the ID. The first assignment carries `creationRequestId` and rechecks the saved card under the task lock. It cannot silently dispatch an edited or already routed card. Independent batch rows have independent IDs.

### Window drafts and host boundaries

Task composition, incomplete checklist rows, feedback, evidence, and review text use `sessionStorage` scoped to the current connection and workspace. Task detail drafts also require the task ID and original creation time. The hosted login session supplies an opaque, non-credential draft scope in the initial HTML and session response. Sign-out or expiry invalidates pending writes. When storage is unavailable the editor warns that its in-memory fallback cannot survive a reload.

Only a minimal recipient reference and attachment references are retained. The draft format excludes pane commands, environment variables, approval selections and merge confirmation. The palette enumerates draft keys and already saved task titles. It never indexes private draft text. A successful save removes only the relevant draft or batch row. Receipt checks can run after a reload, while recording decisions and sending messages still require an explicit action.

The repository picker shares local filesystem detection with attachment handling. A browser, remote daemon or tunneled SSH session must use paths on the connected host. The connected OS determines the path example. A switch invalidates a pending picker or inspection and clears the previous host’s setup and trust selections.

### Repository configuration review

An inspection failure keeps the workspace creation form open. A revision conflict reloads the preview and clears trust and recommended-check selections. The user must submit a fresh decision. Workspace creation and trust application each check the configuration revision again when reading the values to apply.

For an existing workspace, the authenticated `GET /api/workspaces/:id/trust-config` returns the current revision, source location and categories of settings. The summary counts explicit auto-approval requests separately. Only an explicit `?source=<revision>` read includes file contents. It uses the workspace file reader, a fixed relative path and a 1 MiB cap. A partial read or revision mismatch cannot be shown as the reviewed file. The UI sends `repoConfigRevision` with its trust request. The optional field preserves compatibility with older API clients. A caller that omits it does not get this version comparison.

### Directory selection

The companion panel follows a pane or pins a task. A read request can specify one of `paneId` and `taskId`. For a task, the daemon checks the workspace, worktree registration, repository and branch before resolving the directory. The renderer checks the response scope too. A response from an old server that ignored the requested task cannot replace the pinned view.

## Terminal sessions and message delivery

The daemon owns the long-lived `node-pty` sessions, so renderer reloads keep their terminal context. The `@xterm/headless` mirror produces screen snapshots for the `@xterm/xterm` renderer. Split terminals fit their available space as the window, layout, or font metrics change. Panes remember their last stable size across restarts. Returning to a hidden terminal replays the screen snapshot at the fitted size, and pane status stays visible while terminal output is paused.

On pane startup, messages queued while it was stopped are delivered in their original order ahead of later submissions. An automated send waits for the preceding paste’s Enter before writing the next payload. Stopping the pane cancels messages waiting behind that submission.

The queue endpoint reads live pending writes. Its entries contain previews. Full messages are read by handoff ID. A withdrawal can remove a single unwritten entry, preserving other recipients and the durable task record. Once terminal input or directory alignment begins, withdrawal is unavailable. After a lost response the renderer checks the original receipt once without sending another mutation.

SQLite migration 25 indexes outstanding deliveries. Migration 26 adds `delivery_checked_at`. History remains paginated, while active workspace snapshots carry compact outstanding receipts beyond the current page. Newer `deliveryVersion` values take precedence during refresh, including updates for receipts already outside the current page. The renderer retains a bounded set of recent delivery fields to reconcile delayed history pages.

The CLI reports `writing` until the final chunk and optional submit key complete. A restart cancels queued messages and leaves interrupted writes unconfirmed. A versioned `PATCH` to a task handoff can set or clear its manual check timestamp. This changes reminders across clients on the same daemon. The recorded delivery outcome, review round and task state stay intact.

## Sidebar, appearance, and pane models

The sidebar lists agents under their workspaces and remembers each workspace’s expansion state. A diamond marks a blocked agent, a ring marks one waiting for input, and a filled circle marks one working. The sidebar shows the most urgent status for each workspace, using the same shapes on avatars in the 48px rail. The terminal status bar shows the workspace branch, running pane count, and items that need attention. **Activity** shows recent handoffs. **Pending items** requests a compact list across the connected daemon when opened. The list excludes bodies, terminal output and full errors. While open it coalesces relevant WebSocket events and refreshes on focus or reconnect. The return action restores the filter, scroll and focus. It is scoped to the current machine.

The same report powers `24h workspaces attention`. Managed orders use the current receipt to check the candidate, target and review evidence. A card marked ready can still be blocked. Pending plans link directly to their ID, including plans past the overview limit. A plan and its active step share one reminder when both need the same intervention. A paused plan does not request its next step. Opening a reminder cannot dispatch work. Reopening the list clears the plan confirmation.

Read-only reports share the target and lane check for waiting orders within one workspace and one request. Plans can reuse a step receipt from that same read. Active candidate checks and all write paths still validate independently. The daemon reads up to four workspaces at a time and stops scheduling new reads when the client disconnects.

**Runtimes & Config → General** previews a theme’s workspace and terminal colors together. The sidebar theme menu and command palette apply the same presets to open terminals. Search for `ghostty` to select Everforest Dark. The light/dark toggle recalls the last preset used for each appearance.

When creating a workspace or editing a pane in squad settings, search for a model by name, model ID, or provider. The daemon queries the installed `omp`, `agy`, and `opencode` clients on its host and caches each list for five minutes. Refresh the field after changing CLI configuration. Select a preset, enter a custom model ID, or leave the field blank to use the CLI default.

## Loading and terminal delivery

The hosted renderer and desktop shell share the bundle groups in [rendererChunks.ts](../packages/renderer/rendererChunks.ts). The terminal module loads on the first workspace mount. Changing views preserves mounted terminals. Setup without a workspace does not load xterm. A terminal that finishes loading after a modal opens must leave keyboard focus inside that modal. [Deferred views](../packages/renderer/src/components/common/deferredView.tsx) share in-flight imports, keep successful loads and let failed downloads retry in place. A pending dialog uses the standard overlay stack so Escape still works before its implementation arrives.

A stopped client can hold a pending delivery. Waiting for a running client to become idle has a separate deadline. A client or role change invalidates the queued recipient. The daemon still rechecks the task and checkout before writing. A closing task, a changed checkout or an unresolved prompt can prevent delivery. On daemon restart, inspect the receipt before retrying.

## Electron runtime

Headless Electron sessions skip native dialogs, desktop notifications, and the system tray. Closing the window exits the app in a headless session. Set `TWENTYFOUR_SKIP_QUIT_CONFIRM=1` to skip quit confirmation in a desktop session.

## Remote hosted Web UI (opt-in)

By default the daemon serves only `/api/*` and `/ws`; all other paths return `404 WEB_UI_DISABLED`. To host the built renderer for remote or mobile browsers, opt in explicitly:

- `TWENTYFOUR_ENABLE_WEB_UI=1` — enables static Web UI serving (`packages/renderer/dist` or `packages/electron/out/renderer`, overridable via `TWENTYFOUR_WEB_UI_DIR`).
- `TWENTYFOUR_AUTH_TOKEN=<strong-secret>` — **mandatory** whenever `TWENTYFOUR_ENABLE_WEB_UI=1` is bound to a non-loopback `TWENTYFOUR_HOST` (such as `0.0.0.0`, Tailscale IP, or LAN IP); starting without it fails closed with `WEB_UI_AUTH_REQUIRED`.
- `TWENTYFOUR_TRUST_PROXY=1` — opt in only behind a trusted TLS reverse proxy (Nginx, Caddy, Tailscale Serve, Cloudflare Tunnel) so `X-Forwarded-Proto: https` marks session cookies `Secure`, `X-Forwarded-Host` validates proxied same-origin requests against loopback daemons (`127.0.0.1` + `authToken`), and `X-Forwarded-For` supplies client IPs for login rate limiting.

Authentication and browser hardening:

- **No `?token=` query parameters**: URL query token auth is rejected on both `/api/*` and `/ws`. Desktop and CLI callers use `Authorization: Bearer <token>`; browser clients on cross-origin connections exchange Bearer for a 30-second single-use ticket via `POST /api/auth/ws-ticket` and transmit it via `Sec-WebSocket-Protocol: 24h-ws-ticket.<ticket>`.
- **Opaque session cookies & CSRF**: `POST /api/auth/login` verifies `Origin`/`Sec-Fetch-Site`, enforces per-IP login failure rate limits, compares `authToken` in constant time, and sets an opaque random `24h_session` cookie (`HttpOnly; SameSite=Strict; Path=/`; `Secure` on HTTPS). Never stores `authToken` in cookies. Cookie-authenticated write requests require a matching same-origin `Origin` or `Sec-Fetch-Site: same-origin` header.
- **Static isolation & headers**: Unauthenticated HTML requests receive a minimal self-contained login page without exposing renderer JS assets; `/assets/*` requires authentication. Static file resolution canonicalizes via `realpath`, blocks traversal (`..`, `\`, NUL, dotfiles, and symlink escapes), and emits strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on HTML and auth routes.

The hosted login page supports both locales and displays the current host. It checks the session after login. On sign-out the renderer hides the workbench immediately. A lost response triggers a session check and exposes a retry if sign-out cannot be confirmed.

The daemon negotiates Brotli, gzip or identity for authorized JavaScript and CSS under `/assets/`. Text bundles are streamed with backpressure, and caches receive `Vary: Accept-Encoding`. Small files normally use identity. HTML, login pages, API payloads and precompressed fonts bypass this path.

## Verified toolchain and ABI matrix

Verified on Linux x64 (Wayland/XWayland), with automated CI verification across Linux, macOS, and Windows. [`pnpm smoke:toolchain`](../scripts/verify-toolchain.mjs) checks real PTY and SQLite operations in plain Node, Electron Node mode, and Electron main mode.

| Component | Verified version | Notes |
| --- | --- | --- |
| Node.js | `24.21.0` (ABI `137`) | LTS runtime for daemon, CLI, and tooling, pinned in [`.nvmrc`](../.nvmrc) |
| pnpm | `12.11.2` | Workspace manager with `allowBuilds` in [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) |
| Electron | `45.4.1` (Node `24.22.3`, ABI `150`) | Chromium desktop shell |
| `node-pty` | `1.2.0-beta.19` (`node-addon-api@7.1.1`) | The same N-API `pty.node` binary runs in plain Node (ABI `137`) and Electron (ABI `150`). Stays on the beta until a stable release has the macOS fix: `1.1.0` leaks a `/dev/ptmx`, the slave fd and a kqueue fd on every spawn. Patched by [`patches/node-pty@1.2.0-beta.19.patch`](../patches/node-pty@1.2.0-beta.19.patch): on macOS, when all three `posix_openpt()` calls fail (no PTYs or file descriptors left), `pty_posix_spawn` in `src/unix/pty.cc` reads past `low_fds[3]` and closes whatever value it finds. That function is compiled only on macOS (Linux uses `forkpty`) and the bundled macOS prebuild still carries the old code, so the patch makes install compile from source on macOS only (needs Xcode Command Line Tools and Python 3 for `node-gyp`; the result in `build/Release` loads before `prebuilds`). Linux and Windows keep the upstream prebuilds. The version is pinned exactly, because the patch applies only to `1.2.0-beta.19`. The source build targets the host architecture, so macOS packages are built for `arm64` only, matching the release workflow; cross-building `x64` on Apple Silicon would ship an `arm64` `pty.node` next to the unpatched `x64` prebuild |
| SQLite | Built-in `node:sqlite` (`DatabaseSync`) | WAL works in plain Node `24.21.0` and Electron `45.4.1` with zero C++ SQLite rebuilds |
| `electron-vite` | `6.0.0` (Vite `8.3.8`) | Builds Electron main, preload, and the renderer |
| `electron-builder` | `26.18.0` | [`electron-builder.yml`](../electron-builder.yml) configures Linux (`AppImage`, `deb`), macOS (`dmg`, `zip`), and Windows (`nsis`, `zip`) |
| UI stack | React `19.3.1`, Tailwind CSS `4.3.5`, Zustand `5.1.0`, `@xterm/xterm` `6.0.0` | Electron renderer |
| Testing | Vitest `5.1.1` | Unit and contract test runner |
