# The gate

## Commands

- `evaluate` checks a live PR. The lane is the manifest's queue lane when the head branch is `claude/item-<id>`; any other head holds with `no-lane`. It also prints the evidence apart from the verdict; see [Evidence without authority](#evidence-without-authority).
- `replay` reconstructs a verdict for one merged PR. It selects the lane as `evaluate` does and prints the merge commit's `Auto-Merged-By:` line as `marker`.
- `backtest` runs replay for PRs merged from `--since` inclusive to `--until` exclusive. The optional `--base` filters by target branch. It emits one JSON line per PR and a final summary. `anomalies` lists marked merges with a verdict other than `merge`, and `unmarkedNotMerge` lists such verdicts on unmarked merges. PRs whose evidence collection failed appear in both lists because their marker is unknown.
- `audit` reports the commits on a base branch that did not come from a pull request merge GitHub made; see [Audit a base branch](audit.md#audit-a-base-branch). It needs no clone.
- `merge` is the unattended merge path for a session that has no merge tool. It takes `--repo`, `--pr` and `--repo-dir` and no other option, so `--manifest` is a usage error. It evaluates the pull request as `evaluate` does, with the manifest from the default branch. When the verdict is `merge` and the commit of the kit checkout that runs the command equals the `kit` of that manifest, it makes one call, `PUT /repos/OWNER/NAME/pulls/N/merge`, with `merge_method` the verdict's method, `sha` the verdict's `expectedHeadSha`, `commit_title` the pull request title followed by ` (#N)`, as GitHub's own squash merge writes it, and `commit_message` the verdict's marker line. It does not retry. It prints one JSON object: the verdict's fields plus `kit` and `merged`, and exits `0` only after a merge or, on the queue route, an enqueue. When GitHub answers `merged: true` with a 40-character `sha`, `merged` is `true`, `mergeCommit` is that SHA, and the result has no `reason`. In every other case `merged` is `false`; it exits `1`, except after an enqueue, which has `merged: false` with `queued: true` and exits `0`. For a verdict other than `merge` nothing is written, and `reasons` say why. For a kit checkout that is not the pinned commit, or whose commit cannot be read, nothing is written and `reason` is `kit-mismatch`. For a failed write, or an answer that does not report a merge, `reason` is `merge-failed`. `detail` names the failure. A write that times out after GitHub merged the pull request also reports `merged: false`, so look at the pull request before you run it again. On a lane that merges through the merge queue, `merge` enqueues the pull request instead; see [Merge through the merge queue](#merge-through-the-merge-queue).

`evaluate` and `replay` emit a JSON object and exit `0` for `merge` or `1` for any other verdict. `merge` exits `0` only when it merged or enqueued the pull request and `1` otherwise. `backtest` exits `0` after producing a summary even if it found anomalies, so inspect the JSON. It exits `1` if collecting the PR list fails. `audit` exits `0` without findings and `1` with a finding or a failed query. Invalid arguments exit `2`.

## Evidence without authority

The verdict answers whether the lane may merge a pull request, so one outside the lane always holds, however good it is. `evaluate` prints two more fields for a caller that has its own authority, such as an owner's session:

```json
{
  "evidence": { "pass": false, "reasons": [{ "verdict": "fix:ci", "code": "check-failed", "detail": "check" }] },
  "baseIsAncestor": true
}
```

- `evidence.pass` is `true` when the pull request is open, GitHub reports it as mergeable, every check in `checks` succeeded on the head, and the Codex review of the head does not object under `codex_clean`. `evidence.reasons` lists each condition that failed, in the form and order of `reasons`. An invalid manifest or a failed collection does not pass.
- `baseIsAncestor` is whether the base tip is an ancestor of the head, or `null` when the inputs could not be collected. It is not part of `evidence`: a promotion from a long-lived branch can fail it legitimately.

Passing evidence is not permission. It leaves out the lane, holds, a draft, a halt issue and a freeze, which stay in `reasons`; `merge` decides by the verdict alone and does not print it. The exit code follows the verdict too, so read `evidence.pass` from the JSON. A caller that merges on it must require the merge to match `headSha`. What the evidence does not see is in the [threat model](threat-model.md).

## Advisory findings in `decide`

The interactive [`decide`](../examples/pr-review/README.md) takes `policy.codex_clean`, the manifest's field and its one value. Copy it from the repository's manifest if the repository's rules let advisory (P2 or P3) findings pass.

- Absent: strict. A Codex finding of any priority on the current head gives `fix`.
- `"no_blocking"`: an advisory finding alone does not give `fix`. Each one must still be answered, and its thread resolved, before a merge.
- Any other value is `blocked` with `invalid-policy`.

P0, P1, requested changes, an unknown priority and unclear evidence do not pass under either setting.

Under both, `unresolvedThreads` above zero gives `fix`, so count every open thread, advisory ones included. `decide` trusts that count and does not check that each finding was answered; see the [threat model](threat-model.md) for what this leaves open.

## Configure policy

Copy the example manifest and set `kit` to the kit checkout’s 40-character commit SHA. Replace `check` with the exact GitHub Actions check-run name and adapt the base branch, freeze rule, and paths to your repository. Commit it as `.agent-line/manifest.json` on the target repository’s default branch. The gate reads that file from the fetched default branch even when the PR targets another branch. [Example manifest](../examples/manifest.json)

The CLI validates the `kit` field’s format. Pin the kit checkout separately for reproducible runs. `checks` lists the required check names. `codex_clean` is `"no_blocking"`: advisory findings do not stop a merge. The manifest has one lane, of `"kind": "queue"`; its `tier.default` is `"hold"` and `tier.auto` lists the paths it may merge. Built-in holds cover changes such as GitHub workflow files, agent configuration, and dependency manifests. Path rules match case-insensitively. `*` matches within one path segment and a `**` segment matches zero or more segments. Extra path and content holds are configurable. `hold_on_line_change` uses literal text with optional anchors at the start (`^`) and end (`$`). [Manifest validation](../src/core/manifest.js) · [Content rules](../src/core/content.js)

A queue lane reads `.agent-line/queue/<id>.md` from the evaluated base commit. A missing item, unreadable front matter, or `merge: owner` in the item holds the PR for the owner. A lane may set `"merge"` to `"direct"` (the default when absent: `merge` squash-merges) or `"queue"` (`merge` adds the pull request to GitHub's merge queue; see [Merge through the merge queue](#merge-through-the-merge-queue)). `"queue"` together with `freeze_while_open` makes the manifest invalid: a queued pull request lands after the hand-off, when the freeze can no longer be checked. A kit from before `merge` rejects a manifest that sets it. A lane may set `"max_fix_rounds"` (a positive integer or `null`; absent means `null`). The fix-round count is the number of lines that begin with `Review-fix-round:` in the output of `git log --first-parent --format=%B <merge base>..<head>`, so commits of a merged side branch do not count, and every line that begins with the prefix counts, not only a trailer. When the count reaches the cap and `fix:ci` or `fix:codex` would win the evaluation without the cap, the verdict is `hold:owner` with reason `fix-round-cap` and detail `<count> >= <cap>`. The collector reads this log only when the lane sets the cap, and an unreadable log blocks with `collect-failed`, for a pull request with no lane too. A kit from before `max_fix_rounds` rejects a manifest that sets it.

`evaluate`, `replay` and `backtest` accept `--manifest FILE`, which takes precedence over the policy in Git. Treat the file as trusted policy and keep it under operator control, outside the PR checkout. In `replay`, pass a separately verified copy of the policy in effect at merge time when available. In `backtest`, the same supplied file applies to every PR, so use it to evaluate a proposed policy or a window with one verified policy version. By default, replay selects a manifest from the current default branch’s first-parent history using commit timestamps as an approximation.

## Merge through the merge queue

Use `"merge": "queue"` on a lane whose base branch has a ruleset that requires a merge queue; there GitHub refuses the direct merge write. The queue merges a pull request later, after it builds the pull request on top of the base and runs the required checks on that merge group.

**Verdicts.** For a live pull request of such a lane, `evaluate` also reads, through REST, the pull request's issue timeline (`GET /repos/OWNER/NAME/issues/N/timeline`) and the base's active rules (`GET /repos/OWNER/NAME/rules/branches/BASE`). It takes the body from the pull request and the squash settings from the repository object it already reads. The last `added_to_merge_queue` or `removed_from_merge_queue` event of the timeline decides.

- `added_to_merge_queue`: in the queue, `wait:queue`, reason `in-merge-queue`, `detail` the time it was added.
- `removed_from_merge_queue` of the current head. REST gives no reason, only the actor. The merge queue's own account (`github-merge-queue[bot]`, matched by id, login and type `Bot`) removes a pull request whose checks failed or timed out: `update:base` when the base is not an ancestor of the head and `hold:owner` when it is, both with code `queue-failed`. Any other actor dequeued it by hand: `hold:owner`, code `queue-dequeued`. `detail` names the actor and the time. A removal whose time or actor cannot be read holds with code `queue-removal-unreadable`. A closed pull request gets no queue reason; it is `blocked:not-open`.
- A removal was of the current head when a GitHub Actions check run on the head started no later than the removal. GitHub records neither the head of a removal nor the time of an ordinary push, and GitHub refuses a push to a pull request while it is queued. A head pushed after the removal has only later check runs, and the queue accepts a head only after its required checks passed. A start time that cannot be read counts as earlier. A head with no Actions check run that started by the removal gives no queue reason; one without any check run waits for its checks.
- A base that is not an ancestor of the head is no reason alone, because the queue builds on the base itself. A pull request that GitHub reports as not mergeable keeps `update:base` (`base-not-ancestor`) or `blocked:not-mergeable`.

These reasons follow the usual precedence: `wait:queue` is a `wait:*` verdict, so a hold or a block still comes first. `replay` and `backtest` read no queue state, and a stale base gives no reason there either. They read the marker from the merge commit message, as for a direct lane: with the settings below, the squash commit message GitHub's queue writes is the pull request title and body, frozen when the merge group is built.

**`merge`.** On a `merge` verdict, `merge` is `{"route": "queue", "expectedHeadSha": "<sha>", "marker": "<the lane's marker>"}`. After the verdict and the kit pin, `merge` refuses, writing nothing, with `reason` `marker-missing` when no line of the pull request body equals the lane's marker (a line may end in a carriage return), or `squash-settings` unless the repository's squash commit title is `PR_TITLE`, its squash commit message is `PR_BODY` and the base's merge queue squashes. Then it makes one write, `PUT /repos/OWNER/NAME/pulls/N/merge-async` with `{"merge_action": "merge_queue", "sha": <the evaluated head>}`, and does not retry. GitHub answers `pending` with a request `uuid`, and `merge` reads `GET /repos/OWNER/NAME/pulls/N/merge-async/UUID` up to six times, five seconds apart. Each answer prints the verdict's fields plus `kit` and `merged: false`:

- `enqueued`: `queued: true`, exit `0`. An immediate `enqueued` answer, "already in the merge queue", is the same: someone queued the pull request after the evaluation, at a head that cannot have moved since, and the caller treats it as queued.
- `failed`, or a 4xx answer to the write (another head, refused fields): `reason: merge-failed`, GitHub's message in `detail`, exit `1`. Nothing was queued. Pending or failing required checks show up here.
- Still `pending` after the last read, a status that cannot be read, a 5xx answer, or no answer to the write at all: `reason: enqueue-unknown`, exit `1`. The request may or may not have been sent, and its result is unknown, so do not run `merge` again at once; the next `evaluate` or `tend` reads the queue state.

**The caller** writes the marker line into the pull request body before it runs `merge`, and treats `queued: true` as queued, not merged: the pull request stays open until the queue merges it or removes it, and `tend` skips it while it waits. "One write, no retry" holds per `merge` call, not across runs: if the `added_to_merge_queue` event is not yet in the timeline at the next evaluation, the verdict is `merge` again and that run sends a second `PUT`; GitHub answers 200 "already in the merge queue" and nothing is queued twice.

## Interpret results and adopt the gate

A live `merge` verdict includes the expected head SHA and the lane's marker: as the suggested squash commit message (`commitMessage`) on a direct lane, as `marker` on the queue route. If you integrate it into a runner, evaluate immediately before merging and require the merge operation to match that head SHA. Handle `hold:*` as an escalation, `wait:*` as pending, `fix:*` as failed checks or review, `update:base` as a stale base, and `blocked:*` as a stop. Use `reasons` for the details. Start with manual evaluation and backtests to see how the policy behaves on your repository.

The CLI queries GitHub and fetches Git objects into temporary local refs. The fetch writes to the clone’s object store. The CLI leaves the worktree untouched, reads PR contents as Git objects, and performs no GitHub writes except the one squash merge or enqueue request of `merge`. Merge execution, scheduling, hooks, and enforcement belong to the caller or repository configuration. Anyone with sufficient repository permissions can bypass the gate or change its inputs. A merge marker is a convention for auditing. GitHub permissions and branch controls govern enforcement.

Historical results are best-effort. Replay needs the PR head and a reachable merge commit and uses the merge commit’s first parent as the historical base. For a multi-commit PR merged by rebase, that parent can be an intermediate rebased commit. Replay can evaluate against that base without flagging the limitation in `limits`. Historical halt labels, freeze PR retargeting, and later review edits can also affect reconstruction. Inspect `limits` alongside each verdict. Backtest enumerates merged PRs, so use a separate audit if you also need to detect direct branch pushes.
