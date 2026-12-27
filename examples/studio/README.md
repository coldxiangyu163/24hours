# Hand off a local development order

[简体中文](README.zh-CN.md) · [Order template](order.json) · [Plan template](plan.json) · [Scripted demo](demo.mjs)

Choose one executor. Keep discovery and priority in the studio. After assigning the order to 24hours, the studio only reads progress and requests explicit recovery. No callback, scheduled job, provider change, remote push or external messaging is required.

Use a trusted workspace with Git worktrees, a clean local target branch, a developer pane and separate reviewer panes. Define the mandatory checks in the workspace first. The example uses the IDs `prefixes` and `composer`. Agree on the check definitions and keep the regression suite outside the allowed files. An allowed path is a check on committed history. It does not sandbox the process or guarantee that the code is safe to run. Only connect repositories and agents you trust.

## Run a disposable example

With the development dependencies and Git available, run these commands from the 24hours repository.

```sh
pnpm build
node examples/studio/demo.mjs
node examples/studio/demo.mjs --json
```

Each invocation creates an isolated local Git repository, an in-memory daemon on an ephemeral port and two real PTYs. Scripted Node programs stand in for the developer and independent reviewer. The first change leaves a failing test. The repair fixes it. The expected count of incorrect titles goes from 2 to 1 to 0. The example explicitly merges the verified result into its temporary repository, checks the audit and removes that repository on exit. It does not install a CLI, contact a model provider, change a user project or enable a schedule. The JSON result contains the order, observations, final receipt and audit, with fixture IDs that are only valid during that invocation.

## Use the workbench

Open **Delivery** in the sidebar or command palette. Choose **New order** to describe the outcome, select exact repository files and connect the pass condition to a required check. **Import work** accepts JSON from a file or the clipboard. The preview shows the target, responsible developer, review seats, matching project rules, checks and any authorization to advance after a merge. A changed client or policy invalidates confirmation. With several possible owners, select a person explicitly. The house icon makes Delivery the startup view for this workspace on this device.

The overview separates recorded merges, accepted work that still needs a merge, decisions and other active work. Open a row to see the exact version and risks. A stopped pane with queued work needs to start. A pane that exited after receiving the prompt requires inspection. Never resend on the basis of a quiet terminal.

![Delivery overview with an illustrative local team](../../docs/assets/delivery/home-en.png)

[View the order form on a narrow screen](../../docs/assets/delivery/write-order-mobile.png)

The overview checks up to 40 open orders and eight recent plans. Use **Orders and plans** to search all pages, including archived work, by business ID, goal or `#task number`. An exact step ID also locates its parent plan. Waiting orders appear separately from active assignments. A free target puts an eligible order in the decision list. Resuming a paused plan still requires confirmation before starting a waiting order.

## Minimal intake

1. Copy [order.json](./order.json). Supply the actual full target commit, workspace pane IDs, exact repository-relative files and configured check IDs. Use a fresh business ID for a new commission. Dual consensus requires all configured review panes.
2. From an authorized external terminal, use the same workspace and daemon for all calls. `WORKSPACE_ID` below is its stable ID. The target branch and repository live on the daemon machine. The credential belongs in the normal CLI environment, outside the JSON.
3. Save the returned business ID, workspace ID, task ID and current attempt ID. Keep the original order file. Retrieve a fresh receipt when making a decision.

```sh
24h orders import --file order.json -w "$WORKSPACE_ID" --json
24h orders show studio.checklist.001 -w "$WORKSPACE_ID"
24h orders show studio.checklist.001 -w "$WORKSPACE_ID" --json > receipt.json
node examples/studio/check-receipt.mjs order.json "$WORKSPACE_ID" < receipt.json
```

To reject late or conflicting deliveries, pass the most recent previously observed raw receipt as the third argument. For example, run `node examples/studio/check-receipt.mjs order.json "$WORKSPACE_ID" known-receipt.json < receipt.json`. The consumer checks revision, observation time, attempt lineage, owner, candidate and recorded merge identity. Keep raw receipts from the authenticated daemon. This offline comparison cannot tell whether the server has advanced beyond both files. Fetch a new receipt before making any decision.

The optional offline consumer exits 0 for verified acceptance, 2 for work still open or blocked, and 1 for invalid input. It never sends a message or performs a merge. An accepted result can still have uncovered risks. Look at `risks`, `requirements`, `artifacts` and the decision summaries. Re-read before acting since another commit, changed checks or a new requirement can invalidate acceptance. A historical local merge records its target and commit even if the branch later moves.

If a receipt claims success but the evidence disagrees, the reader returns `status: "unknown"` and names missing or conflicting facts in `evidenceGaps`. For example, duplicate check results, a changed baseline file or missing review timestamps invalidate acceptance. A durable local merge may still be recorded even if its acceptance evidence is incomplete. Treat only exit code 0 and `accepted: true` as verified. This is a consistency check on authenticated snapshots. It cannot authenticate an edited file, prove another model ran or inspect the live checkout.

## Protocol

All endpoints are under `/api/workspaces/{workspaceId}/orders`. Use the same daemon authentication as other workspace requests. URL-encode IDs. POST bodies are JSON. A successful HTTP response returns a [receipt](../../packages/shared/src/orders.ts), even when the order is waiting or needs repairs.

| Caller | Request | Body |
| --- | --- | --- |
| Studio | POST collection | The exact order. 201 creates and attempts initial dispatch. 200 returns an existing record. Reusing the ID for different work returns 409. |
| Studio or pane | GET `/{externalId}` | None. Safe after a lost response. |
| Assigned developer | POST `/{externalId}/ack` | `attemptId`. Allowed after the final terminal write. |
| Assigned developer | POST `/{externalId}/submit` | `attemptId`, full `headSha`, `summary`, `risks` array. The daemon reads the real checkout and runs the workspace checks. |
| Each assigned reviewer | POST `/{externalId}/review` | `attemptId`, full `headSha`, `summary`, `decision` of `approved` or `changes_requested`. |
| External intake | POST `/{externalId}/start` | `attemptId` for waiting work when offered in `actions`. |
| External intake | POST `/{externalId}/retry` | `attemptId`, `reason`, optional `developerPaneId` for a new bounded attempt. When HEAD moved, also supply the inspected `expectedHeadSha` or CLI `--sha`. |
| External intake | POST `/{externalId}/retry-review` | `attemptId`, `handoffId` of the one failed or withdrawn request marked `canRedeliver`. |

The pane CLI supplies its own pane ID and hook credential. Never copy a developer credential into a reviewer session. See the [role instructions](../../skills/24hours/SKILL.md#external-work-orders).

## Recovery and acceptance

- Terminal transport, explicit acknowledgement, execution, verification, independent acceptance and local merge are separate facts. A queued or delivered prompt alone cannot qualify a candidate.
- After a timeout, query the original ID. Inspect `status`, `next`, `actions` and `blockers`. An outcome of `unknown` requires reconciliation. Never relaunch the same work on another system because a response was lost. A missing task leaves a retired record while its workspace remains.
- Each repair has a new attempt ID. Keep receipts from earlier attempts for diagnosis. Only the live attempt on the checked revision can pass. At the workspace round limit, return the decision to the owner. The workbench can archive the order while keeping the checkout or authorize a single extra attempt. The decision is recorded against the inspected version and never waives the gate. Automation must stop at `humanActions`.
- Re-check the current target and source in the existing Merge Gate. A passing receipt grants no additional merge authority. The local merge is a separate explicit operation. A pending finalization must be inspected before attempting anything else.
- Single and dual modes require every reviewer named in the order. In a multi-seat Advisor synthesis workspace, name all independent reviewers and the separate `advisorPaneId`. Only after both independent approvals will the Advisor receive a synthesis request. Its delivery and decision appear in `synthesis`. Adaptive review still requires the workspace's existing per-commit decision. Supply enough independent reviewers to satisfy that policy.

## When the target moves before the first assignment

An independent waiting order may be blocked by a preceding merge. If its receipt has `pendingBaseSha`, use **Compare input versions** or the read-only `24h orders compare "$ORDER_ID" -w "$WORKSPACE_ID" --json`. This calls `GET /{externalId}/input`. The preview lists up to 12 paths for a compatible change. For overlapping scope or changed protected tests it lists the affected files.

Only an operator can confirm a descendant commit with unchanged permitted files and protected tests. The service rechecks the original order, workspace policy and client configuration. An existing checkout, any prior handoff, an active assignment or a plan step precludes this update. Confirmation records the reason and both commits in `baseChanges` and the `base_confirmed` audit event. The original order file and task ID are unchanged. No work is dispatched or attempt consumed. Fetch a new receipt before separately starting the order. The old `attemptId` has expired.

Keep the original document for offline inspection. Supply the complete, independently approved input using `node examples/studio/check-receipt.mjs order.json "$WORKSPACE_ID" --confirmed-base "$CONFIRMED_SHA" < receipt.json`. If comparing with an earlier snapshot, put that file before the flag. Never derive the confirmation from the receipt being checked.

## Measured regression

In **New order** or a plan step, use **Add pass condition** for additional checks. For a measurable defect, select **Compare before and after the change**. Enter the metric name, unit, comparison and threshold. Specify one to twelve committed test files outside the allowed edit scope. The preview reads regular files from the input revision without running any check. If an earlier step can change a test, its identity is checked when the step actually starts.

Use a measurement only for conditions that should reproduce a failing result on the input. All measured conditions must reproduce before assignment. Put invariants that already pass in ordinary required checks. One check can report several metrics on separate lines. The workbench compares each outcome independently and runs the shared check once per version.

For a bug with a reproducible UI or performance symptom, add an optional metric to a criterion. This example counts saved titles that differ from an independent fixture.

```json
{
  "id": "save",
  "description": "Every saved title matches the expected text.",
  "checkId": "composer",
  "metric": {
    "key": "incorrect_titles",
    "unit": "titles",
    "comparison": "at_most",
    "target": 0,
    "testFiles": ["test/check-saved-titles.mjs"]
  }
}
```

The mandatory workspace command must print one complete line such as `24H_METRIC incorrect_titles 4` on stdout. The daemon runs this check on the pristine task checkout before sending a prompt. It records a reproducible failure only with an observed number outside the target and exit 0 or 1. Keep stdout short. Duplicate markers, truncated output, timeouts, missing files and unrelated failures do not establish a baseline. A candidate must pass the same configured check and meet the limit. `at_least` reverses the comparison for throughput or coverage. The check itself determines the measurement method.

Use numbers that round-trip through the JSON number format. A check can print `0.000` or `1.25e-3`. A nonzero observation such as `1e-400` cannot be stored as zero. A reading such as `1.00000000000000001` cannot be rounded down to a passing 1. Choose a different unit or precision in the measurement code. A lossy target is rejected during import. An unrepresentable observation holds the work for inspection. Older snapshots contain stored numbers only. Recovering discarded precision requires a new observation.

The receipt includes each protected file's Git blob, both observed numbers and their commit IDs. The whole candidate history must stay within the allowed files. Protect the runner, assertions and input fixtures. A check can still be incomplete or misleading. Reviewers must independently inspect the behavior and remaining risks.

## Split a goal into bounded steps

Open **Delivery → New plan**, describe the overall goal and paste a list into the first step. Use **Split into steps** to create up to 30 editable steps. Choose the files, pass condition, required check and members for each. Adding another step carries over the previous team and check, leaving its scope and pass condition blank.

Set prerequisites by selecting earlier steps. Shared files need a direct or transitive dependency. Renaming a business ID keeps these links intact. Copy the normalized JSON from the preview if needed. Confirmation creates only the first task.

The plan draft and single-order draft are separate in each window. Reopening the editor clears the automatic-start checkbox. If a confirmation is interrupted, open the pending item in Delivery to check the original document without resubmitting it.

Use [plan.json](./plan.json) to specify the goal, starting revision, prerequisites and acceptance criteria. Each step owns one work order. A lead or Advisor can run the read-only check. The studio authorizes intake. The default is manual advancement.

```sh
24h plans check --file plan.json -w "$WORKSPACE_ID" --json
24h plans import --file plan.json -w "$WORKSPACE_ID" --json
24h plans show studio.titles -w "$WORKSPACE_ID" --json
24h orders show studio.titles.parse -w "$WORKSPACE_ID" --json
```

The server reserves all business IDs together and sorts steps in dependency order. A repeated file must have an explicit predecessor. Work on a local target stays serial even across independent steps. A signed-off candidate alone cannot start a dependent task. After a local merge, read `nextStepId`, `expectedBaseSha` and `controlVersion` together. Use `24h plans advance <plan-id> <next-step-id> --sha <expected-base-sha> --plan-version <controlVersion>`. With squash or merge commits the resulting target SHA can differ from the reviewed candidate.

Set `autoAdvanceOnMerge` to true only to authorize the immediate next step after each matching local merge. This never authorizes merging, changing providers or rerunning a lost operation. Use `24h plans pause <plan-id>` to block new steps. Resuming with `24h plans resume <plan-id>` or restarting the daemon never replays missed events. A changed target, team or check policy requires inspection.

In Delivery, use **Start next step** to review the previous merge, developer, reviewers, files and pass conditions. Expand the input revision to inspect the full commit. Any tests produced by earlier steps can now be checked against that commit. Missing tests or a change in the previewed rules, team or availability can require another review. **Create waiting task** does not dispatch automatically.

If the response to advance, pause or resume is lost, the UI checks the original plan without replaying the change. After a reload, look for the unresolved change under **Delivery**. The window retains only the step ID and input commit, or the expected pause state and version. With browser storage disabled, note the plan ID before reloading. Use `24h plans show <plan-id> --json` to read its current state.

A pause can still hold a new step while its worktree or initial measurement is being prepared. Instructions already placed in a terminal queue stay there. Review that queue separately if you want to withdraw one. After resuming, read the held order again and explicitly start it with its new `attemptId`. A recorded baseline is reused after verifying the prepared checkout. Pending edits or a different commit prevent dispatch.

`pause`, `resume` and `advance` accept the optional `--plan-version` flag. Supply the `controlVersion` from the last read to prevent a delayed request from changing a newer decision. This version advances on each actual pause or resume, even if the target SHA and the next step stay the same. A rejected request requires another read. Do not automatically resend it.

## Verify a whole plan

Open **Delivery evidence** on the plan. Copy the integrated commit, a summary or the JSON bundle. Each row distinguishes the approved candidate from the resulting local merge. Expand a row for measurements, review notes, files and reported risks. Keep the export local. It may include private feedback and review text.

Retain the original plan and independently record the workspace ID and target branch. These examples use `studio.titles` and `main`.

```sh
24h plans next studio.titles -w "$WORKSPACE_ID" --json
24h plans evidence studio.titles -w "$WORKSPACE_ID" --json > evidence.json
node examples/studio/check-plan.mjs plan.json "$WORKSPACE_ID" main < evidence.json
```

Use the first command only for an eligible step. It never starts work. After approval, take `document.externalId`, `document.baseSha`, `controlVersion` and `stamp` from that same preview. Confirm once. If the response is lost, use the read-only `plans show` and `plans evidence` commands.

```sh
24h plans advance studio.titles "$STEP_ID" -w "$WORKSPACE_ID" --sha "$BASE_SHA" --plan-version "$VERSION" --preview-stamp "$STAMP"
```

Keep `check-plan.mjs` and `check-receipt.mjs` together. They require only Node. To reject stale results, pass a previously retained raw evidence file as the fourth argument after the target branch. Exit 0 requires every step and the checkout at capture to match. Exit 2 means work is incomplete, proof is insufficient or the checkout could not be confirmed. Exit 1 signals invalid or inconsistent input. `verified` refers to the recorded integration. `currentAtCapture` additionally requires a clean checkout of the expected branch at the resulting commit. The offline check cannot authenticate a file or detect changes made after capture.

### Compare with a local checkout

Matching fields in a snapshot do not establish what Git actually integrated. Keep `check-git.mjs` alongside the consumers and point `--repo` at a trusted local checkout. Both consumers support this option.

```sh
node examples/studio/check-plan.mjs plan.json "$WORKSPACE_ID" main --repo "$CHECKOUT" < evidence.json
node examples/studio/check-receipt.mjs order.json "$WORKSPACE_ID" --repo "$CHECKOUT" < receipt.json
```

The check reads input, candidate and integration objects. It compares the full file diff and intermediate history to the declared scope, verifies protected test blobs, and checks file trees and parents for each merge strategy. Put `--repo` last. A single order with a confirmed input change still requires an independently supplied `--confirmed-base`.

`repository.verified` indicates a match to the available objects. `repository.current` additionally requires the expected branch to be checked out, clean and at the resulting commit. With `--repo`, exit 0 requires a current, merged result. Inspect `dirty`, `other_branch`, `moved` or `unknown` before continuing. A copy containing only the target branch may lack the original candidate after a squash. The checker does not fetch objects, switch branches, rerun project tests or write to the checkout. It cannot establish who performed the reviews.

## Read local team capacity

`24h resources --skill-tag ui --skill-tag typescript --channel personal --json` filters advice by all requested skills and the explicitly named billing boundary. An omitted channel means the report can show members from multiple channels. It does not authorize switching. No candidate is recommended when none qualifies.

To set a pane's local profile, first read its current revision and adapter using `24h resources --json`. Use `24h resources profile <pane-id> --file profile.json` from the external terminal with a complete replacement such as the following. Replace the example values before use.

```json
{
  "expectedRevision": 0,
  "adapterId": "pi",
  "skills": ["ui", "typescript"],
  "channel": "personal",
  "quota": { "remaining": 3, "resetsAt": "2030-01-01T00:00:00Z" }
}
```

The optional quota is an operator's observation at a point in time. No provider is queried. A report of zero or an expired observation excludes that pane from recommendations until refreshed. Without a quota the status is unknown. No fixed cap is imposed. Editing startup settings invalidates the old profile. The service excludes busy, disconnected, blocked and already assigned panes. For equally available developers, it compares returns among completed attempts in the last 50 orders with one prior success and one prior return for small samples. Reviewers are never ranked by approval rate. Recommendations never move an assignment or select a different model.

## Keep project decisions and inspect the audit

Use **Delivery → Project memory** for decisions, failure notes and approved rules. Name the tracked files and describe the conditions for reconsideration. Only current rules matching the permitted scope are sent to the developer and reviewers. When the bound files change relative to the confirmed revision, the workbench flags the note and pauses its use. Unrelated changes leave the rule current. A human assesses the written conditions. The original receipt retains the rule revision used for that attempt.

```sh
24h memory -w "$WORKSPACE_ID" --json
24h memory archived -w "$WORKSPACE_ID" --json
24h delivery --since 168 -w "$WORKSPACE_ID" --json
24h delivery --since 168 --issues -w "$WORKSPACE_ID" --json
```

The read-only audit accepts 24 or 168 hours. It distinguishes assignment writes, acknowledgements, submissions, coordinator requests, owner decisions and local merges. Compare proof against the candidate SHA, including when a squash or merge produces a new SHA. Each page lists up to 80 facts. Totals cover the entire reporting window. A transport start is recorded before writing to the PTY. Neither a transport count nor a successful exit establishes how many model invocations occurred.

Select **Flagged events only** in the audit or use `--issues` for repeated or unconfirmed assignment writes, unchanged submissions and missing or mismatched merge proof. Each event counts once even if it carries two warnings. For older records, repeat the command with `--cursor "$NEXT_CURSOR"` using the response's `nextCursor` and the same workspace, hours and filter. Follow pages until that field is absent. Do not add the totals from separate pages. The cursor holds the event window steady. A handoff can still settle. Open the original order and check its current attempt before acting.

A partial window is explicitly flagged. Even a complete calendar window does not prove that the daemon ran continuously. Before assessing an unattended trial, independently record service availability and any human coordination outside 24hours. Keep these observations local to the explicitly authorized project.
