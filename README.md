# agent-pipeline-kit

A command-line tool for coding-agent pipelines on GitHub: a merge gate, and the queue steps of an unattended run. It evaluates a pull request against repository policy, GitHub Actions checks, and Codex review evidence for the PR head, tends the open queue pull requests, tests several of them against the base in one batch, and picks the next queue item. Use it before a merge, in each run of a queue, or to audit merged pull requests.

## Migration target

These diagrams record the workflow that consumer repositories are moving toward. The first shows where they started.

### Before migration

Three runners made merge decisions independently.

```mermaid
flowchart TD
  subgraph MR["Multi-repo maintenance routine"]
    direction TB
    h1["Procedure text classifies the PR"] --> h2["Agent decides whether to call<br/>a bash gate script"] --> h3["Agent merges"]
  end
  subgraph GR["Game repo runner, merges into a preview branch"]
    direction TB
    i1["Prose merge conditions in the runner spec<br/>the agent judges them"] --> i3["Agent merges"]
  end
  subgraph QR["quorum-election-simulator runner"]
    direction TB
    q1["Prose merge conditions in the runner spec<br/>the agent judges them"] --> q3["Agent merges"]
  end
```

### Shared gate

The caller runs the gate and handles the verdict. A `merge` verdict lets the caller proceed through its normal permission checks. The PreToolUse hook is the adapter for single-repo sessions; see [Install the hook](#install-the-hook). Use an explicit procedure call in environments where the hook probe cannot establish reliable coverage.

```mermaid
flowchart TD
  call["Any session wants to merge"] --> gate{"gate<br/>one tested program"}
  gate -->|"merge"| pass["Normal permission handling<br/>and classifier still apply"] --> done["Merge as the owner<br/>deploys fire as today"]
  gate -->|"hold"| hold["Runner: denied, left for the owner<br/>Interactive: ask the owner"]
  gate -->|"fix / update / wait / blocked"| deny["Runner: denied with the reason<br/>Interactive: ask recommended, not decided"]
  how["Who runs the gate<br/>single-repo session: PreToolUse hook<br/>multi-repo session and Codex: procedure call"] -.-> gate
```

### Workflow

The night runner, local review loop, and owner session share the gate. Keep one existing runner per queue. The caller reruns `evaluate` after review or owner confirmation and immediately before merging, then requires the merge to match the reviewed head SHA. Owner confirmation and strong review resolve holds in the owner-directed path. Unattended merges require a `merge` verdict. The operator schedules morning replay. Direct-push detection and GitHub control drift checks are planned.

```mermaid
flowchart TD
  q["Queue item<br/>enters only through an owner-merged PR"] --> r["Night runner<br/>claims, implements, runs its own critic"]
  r --> pr["PR"]
  pr --> ci["CI and native Codex review<br/>on GitHub"]
  ci --> g{"gate"}
  g -->|"fix: go back and fix"| r
  g -->|"merge"| m["Merged"]
  g -->|"hold: strong review"| s["Local strong-model review<br/>review loop started by the owner"]
  g -->|"hold: owner"| o["Owner<br/>cloud or local session"]
  r -->|"round cap, or 6 h without progress"| d["Parked<br/>one question and a recommended answer"]
  d --> o
  s -->|"Owner-directed merge after review and gate rerun"| m
  o -->|"Owner confirms and reruns the gate"| m
  m --> desk["Morning desk<br/>replays the gate the next day"]
  desk -.->|"anomalies and to-do lists"| o
```

**Pull request states in the target workflow.** These transitions describe actions taken by the caller and owner. The diagram omits `update:base`, `blocked:*` and the batch verdicts of [Batch tests](#batch-tests).

```mermaid
stateDiagram-v2
  state "Open" as Open
  state "Waiting" as Waiting
  state "Fixing" as Fixing
  state "Awaiting strong review" as Strong
  state "Awaiting owner" as Owner
  state "Merged" as Merged
  state "Closed" as Closed
  [*] --> Open
  Open --> Waiting: CI or Codex not finished
  Waiting --> Open: results arrive
  Open --> Fixing: fix - CI failed or Codex P0 or P1
  Fixing --> Open: runner pushes a fix
  Fixing --> Owner: round cap, or 6 h without progress
  Open --> Strong: hold - strong review
  Strong --> Merged: owner-directed merge after review and gate rerun
  Strong --> Strong: review worker pushes a fix, re-review
  Open --> Owner: hold - owner, FAILED prefix, or draft
  Owner --> Merged: owner confirms and reruns the gate
  Owner --> Closed: owner rejects
  Open --> Merged: merge - auto tier
  Merged --> [*]
  Closed --> [*]
```

### Repository layout

The target includes the hook and its bootstrap, and a planned shared runner procedure. The bootstrap fetches the pinned kit commit by SHA, checks the fetched commit against the pin and runs it; it does not check that the commit is reachable from the kit’s default branch, and the owner approves pin changes. Keep the consumer as the sole attached repository for a hook-based session and read the public kit at its owner-approved pin. The cloud probe showed that one pinned file can be read anonymously at its raw URL and that the pinned commit can be fetched through the cloud Git proxy, which is credentialed, so only the raw read is anonymous. The kit is not vendored. The public kit uses synthetic or public fixtures. Private consumer names, account and deployment settings, queue and report data, and secrets stay outside it. Existing GitHub controls stay in force. The current CLI reads the manifest and returns verdicts.

```mermaid
flowchart TD
  subgraph KIT["agent-pipeline-kit, public, one copy"]
    k["Gate library and tests<br/>hook script<br/>generic runner procedure<br/>queue and report formats, templates"]
  end
  subgraph REPO["Each consumer repository keeps only"]
    m1["manifest<br/>pins a kit commit"]
    m2["rules.md<br/>this repository's own rules"]
    m3["hook settings and bootstrap"]
    m4["queue and reports"]
  end
  subgraph RUN["When a scheduled task runs"]
    rd["Read the manifest"] --> ft["Fetch the kit at the pinned commit"] --> go["Follow the generic procedure plus rules.md"]
  end
  k -.->|"referenced by commit SHA"| m1
  m1 --> rd
  m2 --> go
  m3 -->|"runs the gate on a merge call"| go
  go -->|"writes"| m4
```

### Shared policy and cutover

The target policy combines an immutable kit floor with a consumer allowlist that defaults to a hold. Three readers share the kit floor and the consumer manifest: the PR evaluator, which `tend` also uses, the `check-paths` command, and the runner hook. Today the runner hook gates only merge tool calls. Enforcing the floor patterns marked for write and push checks in the hook is the target and is not implemented yet.

The kit is also the queue loop of a run, not only a gate in overlay: `tend` and `pick` give one behaviour for each rule of tending and claiming; only numbers and the base branch are manifest settings. Each consumer adopts them in its own change. Rules only one repository has stay in that repository's procedure.

For merges, start by backtesting and running the gate in shadow mode. During overlay, require both the existing rules and the gate to allow an unattended merge. Switch only after every existing hold has equivalent coverage or an explicit, recorded retirement, the path check without a PR exists, and the branch used to read policy is settled. Then replace duplicated rules with a pointer to the shared policy. [Historical hook plan](https://github.com/yusaanthya/agent-pipeline-kit/blob/7d311aba10120e0ebd1026700e8e07e62b81f878/docs/implementation-plan.md#11-slice-4-the-hook-reads-the-same-policy) · [Historical open questions](https://github.com/yusaanthya/agent-pipeline-kit/blob/7d311aba10120e0ebd1026700e8e07e62b81f878/docs/open-questions.md)

## Run the gate

Use Node.js 22 or newer, Git, and an authenticated GitHub CLI (`gh`) with read access to the target repository, and write access for `merge`. Except for `audit`, use a trusted local clone of the target repository with `origin` pointing to that same repository and enough history to resolve the relevant commits. There are no npm dependencies to install.

Run from the kit checkout and replace the repository, PR number, clone path, and dates with your own values. These commands assume a configured queue lane targeting `preview`. For live evaluation, pick an open PR with a `claude/item-<id>` head. For replay, pick a merged PR.

```sh
node src/cli.js evaluate --repo OWNER/REPO --pr 123 --repo-dir /path/to/repo
node src/cli.js replay --repo OWNER/REPO --pr 122 --repo-dir /path/to/repo
node src/cli.js backtest --repo OWNER/REPO --repo-dir /path/to/repo --since 2026-11-01 --until 2026-11-08 --base preview
node src/cli.js check-paths --repo OWNER/REPO --repo-dir /path/to/repo --base main --head 0123456789abcdef0123456789abcdef01234567 --lane nightly
node src/cli.js merge --repo OWNER/REPO --pr 123 --repo-dir /path/to/repo
node src/cli.js batch --repo OWNER/REPO --repo-dir /path/to/repo
node src/cli.js audit --repo OWNER/REPO --base preview --from 0123456789abcdef0123456789abcdef01234567
npm test
```

- `evaluate` checks a live PR. Pass `--lane` for a caller lane. A configured queue lane is inferred from a `claude/item-<id>` head branch.
- `replay` reconstructs a verdict for one merged PR. A caller lane is inferred from an exact `Auto-Merged-By:` line in the merge commit message that identifies one configured caller lane. Before cutover, configure every merging routine to stamp the lane of the PR it merges, including when another routine handles that lane.
- `backtest` runs replay for PRs merged from `--since` inclusive to `--until` exclusive. The optional `--base` filters by target branch. It emits one JSON line per PR and a final summary. `anomalies` lists marked merges with a verdict other than `merge`, and `unmarkedNotMerge` lists such verdicts on unmarked merges. PRs whose evidence collection failed appear in both lists because their marker is unknown.
- `check-paths` reports whether the change-set conditions of `evaluate` would hold a head commit that has no pull request, such as an unpushed commit in the clone, against a base branch fetched from `origin`. It checks nothing else, so the result is `clear` or a `hold:*` or `blocked:*` result, never `merge`. Without `--lane` the lane conditions are skipped. `--item ID` with a queue lane exempts that item's own report.
- `audit` reports the commits on a base branch that did not come from a pull request merge GitHub made; see [Audit a base branch](#audit-a-base-branch). It needs no clone.
- `merge` is the unattended merge path for a session that has no merge tool. It takes `--repo`, `--pr` and `--repo-dir` and no other option, so `--lane` and `--manifest` are usage errors. It evaluates the pull request as the hook does for a merge call whose `commit_message` is exactly the selected lane's marker: the manifest comes from the default branch, a queue lane from the `claude/item-<id>` head, otherwise the caller lane whose `title_prefix` the title starts with. When the verdict is `merge` and the commit of the kit checkout that runs the command equals the `kit` of that manifest, it makes one call, `PUT /repos/OWNER/NAME/pulls/N/merge`, with `merge_method` the verdict's method, `sha` the verdict's `expectedHeadSha`, `commit_title` the pull request title followed by ` (#N)`, as GitHub's own squash merge writes it, and `commit_message` the verdict's marker line, followed by the line `Batch-Tested: <commit>` when the verdict's `merge` has a `batch` ([Batch tests](#batch-tests)). It does not retry. It prints one JSON object: the verdict's fields plus `kit` and `merged`, and exits `0` only after a merge. When GitHub answers `merged: true` with a 40-character `sha`, `merged` is `true`, `mergeCommit` is that SHA, and the result has no `reason`. In every other case `merged` is `false` and it exits `1`. For a verdict other than `merge` nothing is written, and `reasons` say why. For a kit checkout that is not the pinned commit, or whose commit cannot be read, nothing is written and `reason` is `kit-mismatch`. For a failed write, or an answer that does not report a merge, `reason` is `merge-failed`. `detail` names the failure. A write that times out after GitHub merged the pull request also reports `merged: false`, so look at the pull request before you run it again.

`evaluate` and `replay` emit a JSON object and exit `0` for `merge` or `1` for any other verdict. `merge` exits `0` only when it merged the pull request and `1` otherwise. `check-paths` exits `0` for `clear` and `1` otherwise. `backtest` exits `0` after producing a summary even if it found anomalies, so inspect the JSON. It exits `1` if collecting the PR list fails. `audit` exits `0` without findings and `1` with a finding or a failed query. Invalid arguments exit `2`.

## Try an interactive review offline

The separate `pr-review` command reads local JSON and recommends the next step
for an interactive review. It can also compare labelled cases to earlier skill
decisions. It never calls GitHub, modifies PRs or grants permission to merge.

```sh
node src/pr-review.js decide --snapshot examples/pr-review/snapshot.json
node src/pr-review.js replay --cases examples/pr-review/cases
```

See [snapshot fields and replay metrics](examples/pr-review/README.md).
The gate's existing `replay --repo … --pr …` still reconstructs a merged PR.

## Tend and pick a queue

Two read-only commands for the queue steps of an unattended run; a third, `batch`, pushes one branch and is described under [Batch tests](#batch-tests). `tend` and `pick` each take `--repo` and `--repo-dir` and no other option, read the manifest from the fetched default branch, make no GitHub write, delete the temporary refs they fetched and print one JSON object with the `kit` commit. Every answer exits `0`, `none` and `stop` included. A query that fails or cannot be evaluated gives no partial answer: it prints `{"error": "<code>", "detail": "...", "kit": "..."}` and exits `1`. Invalid arguments exit `2`.

```sh
node src/cli.js tend --repo OWNER/REPO --repo-dir /path/to/repo
node src/cli.js pick --repo OWNER/REPO --repo-dir /path/to/repo
```

**`tend`** lists the open pull requests of the queue lane (head `claude/item-<id>` in the repository, base the lane's `base`), oldest first, evaluates each as `evaluate` does, and answers with the first one whose verdict asks for a merge, a fix, an update or a mark:

```json
{"action": "fix", "pr": 12, "headSha": "<sha>", "verdict": "fix:ci", "reasons": [{"verdict": "fix:ci", "code": "check-failed", "detail": "check"}], "skipped": [{"pr": 9, "verdict": "hold:owner", "reasons": [{"verdict": "hold:owner", "code": "draft"}]}], "kit": "<sha>"}
```

| Verdict | `action` |
| --- | --- |
| `merge` | `merge` |
| `fix:ci` or `fix:codex` | `fix` |
| `update:base` | `update` |
| a reason `fix-round-cap` or `review-cap` | `mark`, with `note`, the text the run writes when it marks the pull request for the owner |
| `test:batch`, or `wait:batch` with reason `batch-order` | the pull request wants a batch test; see below |
| any other `hold:*`, `blocked:*` or `wait:*` | none: the pull request is listed in `skipped` and the next one is evaluated |

When no pull request needs an action, the answer is `{"action": "none", "skipped": [...]}`, so a lane with `auto_merge` false always gives `none`. A reason `collect-failed` is an error, never a skip. `tend` does not decide when a review is requested.

On a lane that sets `max_batch`, a pull request can want a batch test. Pull requests are still read oldest first, and a `merge`, `fix`, `update` or `mark` is still answered where it is found, with one difference: after a pull request that wants a batch test, a `fix`, `update` or `mark` is passed over and the rest of the lane is read. A `merge` found there is the answer. Otherwise the answer is `{"action": "batch", "pulls": [{"pr": 12, "headSha": "<sha>"}], "skipped": [...]}` with every pull request that wants a batch test, oldest first, unless a pull request waits with reason `batch-pending`; then it is the oldest `fix`, `update` or `mark` that was passed over, or `none`. On `batch` the run calls the `batch` command, which decides which of those pull requests the batch holds. `skipped` lists the evaluated pull requests the answer does not act on; for an answer about one pull request, those read before it.

**`pick`** answers whether the run may claim, and which item:

- `{"action": "stop", "reason": "<reason>", "detail": "..."}`. `claim-in-progress`: a branch with a `claude/item-` head and no pull request from it in any state, whose tip commit's committer date is under 3 hours old. `orphaned-claim`: such a branch 3 hours old or older; it is reported before a claim in progress, and both before the cap. `open-cap`: the repository's open `claude/item-` pull requests, into any base, have reached the lane's `max_open`.
- `{"action": "item", "id": "<id>", "base": "<lane base>", "baseSha": "<sha>", "skipped": [...]}`: claim that item at that base commit.
- `{"action": "none", "reason": "waiting" | "empty", "skipped": [...]}`. `waiting`: an unclaimed ready item is blocked only by an unmerged dependency. `empty`: no unclaimed ready item can ever be selected.

The items are the `*.md` files in `.agent-line/queue/` at the base tip. In a shallow clone, `pick` deepens the base history with `git fetch --unshallow` before reading it. The kit checks what it uses: the file name is `<id>.md`; the front matter is well formed (`key: value` lines, no repeated key); `id` is lowercase letters and digits in hyphen-separated groups; `status` is lowercase words joined by hyphens, such as `ready` or `needs-art`; `created` is an ISO 8601 time with a zone; `dependsOn`, when present, is a flow list of existing ids, with or without quotes (`[a-b, c]`, `["a-b"]`, `[]`); `merge`, when present, is `runner` or `owner`; the body has exactly the headings `## Goal`, `## Acceptance criteria` and `## Out of scope`. Other keys are ignored. An item is claimed when the branch `claude/item-<id>` exists in the repository or a pull request from that branch of the repository exists in any state; forks never count. `pick` selects, among valid, unclaimed items with `status: ready`, the earliest `created` (compared as instants), then the lowest `id`, whose dependencies are all satisfied. A dependency is satisfied when its pull request is merged into the lane's base and no later commit on the base reverts it: a message containing `Reverts OWNER/REPO#<n>`, or a title that starts with `Revert "<title>"` or with `Revert "<title> (#`, where `<title>` is that pull request's title. An item can never be selected when its file or something in its `dependsOn` chain is invalid, is unclaimed and not `ready`, was closed without merging into the base, was reverted, or forms a cycle. `skipped` lists each invalid item (`invalid`) and each unclaimed ready item with an unmet dependency (`dependency-unmerged`, `dependency-invalid`, `dependency-not-ready`, `dependency-closed`, `dependency-reverted` or `dependency-cycle`), with the item where the chain fails in `detail`.

A queue lane may set `"max_open"` (a positive integer); without it `pick` has no open cap. A kit from before `max_open` rejects a manifest that sets it. A queue lane may also set `"max_batch"` (an integer from 1 to 64; a caller lane may not), which turns on [batch tests](#batch-tests); a kit from before `max_batch` rejects a manifest that sets it.

One run, in outline:

1. Run `tend`. On an action, act on that pull request as the repository's procedure says; after pushing a fix or an update, request a review. On `batch`, run `batch`. On `none`, go on. Right after a merge GitHub has not yet computed whether the other pull requests still merge cleanly, so they give `wait:mergeable` for a short time.
2. Return to a clean checkout of the base: abort an unfinished merge, discard uncommitted and untracked files, and check out the base.
3. Run `pick`.
4. On `item`, claim it: push `claude/item-<id>` at `baseSha` with one empty commit, without force. A rejected push means another run claimed it.

What a run does after each `stop` reason, after `none`, and after an error is the repository's decision.

## Batch tests

Without batches, a pull request merges only when its head contains the base tip, so every merge makes every other open pull request stale: each needs an update commit, a new CI run and a new review. On a queue lane that sets `"max_batch"` (an integer from 1 to 64, the most pull requests in one batch), a head that does not contain the base tip but merges cleanly is tested with others instead. The review stays bound to the pull request's own head, which no update commit moves, and one CI run on the merged result stands for the base. A lane without `max_batch`, and every caller lane, behaves as before: `update:base`.

```sh
node src/cli.js batch --repo OWNER/REPO --repo-dir /path/to/repo
```

**A batch** is a commit the kit builds in the object store of the clone: the base tip merged with each pull request head in order, one merge commit per head, each with the line `Batch-Base: <base tip>` in its message. Nothing is checked out and no pull request code runs. `batch` pushes it, without force, as the new branch `claude/batch-<base tip SHA>-<n>`, where `<n>` is one more than the highest number already used for that base tip. The kit never moves or deletes a batch branch; the branches are the record of what was tested. The repository's CI must run the manifest's `checks` on pushes to `claude/batch-**`, under the same check-run names, or every batch waits forever.

**`batch`** evaluates the lane as `tend` does and writes only when `tend` would answer `batch` and the kit checkout is the commit the manifest pins. From the pull requests that want a batch test it takes the oldest, at most `max_batch`, and halves that set while it contains a whole batch that already failed on this base tip. A head that conflicts with the base and the heads before it is left out and reported. It prints one JSON object and exits `0` only after the push:

```json
{"created": true, "branch": "claude/batch-<base sha>-1", "commit": "<sha>", "base": "preview", "baseSha": "<sha>", "pulls": [{"pr": 12, "headSha": "<sha>"}], "conflicts": [14], "kit": "<sha>"}
```

Otherwise `created` is `false`, nothing is pushed and it exits `1`, with `reason`: `tend-first` (`tend` asks for another action, named in `detail`), `nothing-to-test`, `kit-mismatch`, `base-moved` or `head-moved` (the base tip or a head changed while the batch was built), `no-clean-merge` (every head conflicts; `conflicts` lists them) or `batch-failed` (a git or GitHub error, the rejected push of a branch another run created included; `detail` names it). A query that fails during the evaluation prints `{"error": ...}` as `tend` does.

**What a batch proves.** For a queue pull request whose head does not contain the base tip, `evaluate` reads the batches on `claude/batch-<base tip SHA>-*` and the batch named by a `Batch-Tested:` line in the base tip's commit message. It recomputes each one with git: a first-parent chain of two-parent commits from the named base, each holding exactly the clean merge of its second parent. A commit built or edited any other way proves nothing. A batch counts for a head when the base's tree is exactly the tree the batch held before that head: the batch base's tree for its first head, otherwise the tree after the head before it. So the pull requests of a batch merge in the batch's order, and a commit on the base from anywhere else ends what is left of the batch.

| Situation | Verdict and reason |
| --- | --- |
| The required checks passed on a batch in which the head is next | no reason; a `merge` verdict has `merge.batch`, the batch commit |
| The same, but what the head's step in that batch changed fails a change-set condition the pull request's diff passes | the verdict of that condition, `batch-step-rule`, detail `<code> <detail> on <commit>`; see below |
| The checks of such a batch have not finished | `wait:batch`, `batch-pending` |
| The checks passed, but pull requests before it in the batch have not merged | `wait:batch`, `batch-order` |
| A required check failed on a batch that holds only this head | `fix:ci`, `batch-check-failed`, detail `<check> on <commit>` |
| A required check failed on a batch that holds other heads too | `test:batch`, `batch-failed` |
| A required check ended with another conclusion, such as `cancelled` or `skipped` | `blocked:batch`, `batch-check-conclusion`: no new batch is built; run the check again on the batch commit, or wait for the base to move |
| No batch holds the head on this base | `test:batch`, `batch-needed` |
| GitHub reports that the head conflicts with the base | `update:base`, as without batches |

When several batches hold the head, the strongest decides: passed and next, then not finished, then failed alone, then another conclusion, then waiting its turn, then failed with others. A head that failed alone on this base is fixed even while it waits its turn in an older batch, because that batch passed with heads before it that have not merged. Another conclusion outranks the two results that would ask for a new batch, so a batch is not built again for a check that keeps ending cancelled or skipped. `wait:batch` and `test:batch` rank below `fix:ci`, `fix:codex` and `update:base`, so a pull request with its own failure is fixed first. A pushed fix is a new head, which no failed batch holds.

**What lands.** The change-set conditions (floor, hold paths, the lane's tiers and line budget, file mode, binary content, content rules, an empty change, a path that is not UTF-8) are judged on the pull request's diff from the merge base to the head, as without batches. With a batch that diff is not what lands: the merge can carry an edit to another place. The base renames `docs/a.md` to `AGENTS.md` and the head edits `docs/a.md`: the merge is clean and the edit lands in `AGENTS.md`. Or the base adds a heading above a line the head edits, and the edit lands in a section a `sections_only` rule does not allow. So when a batch stands as the evidence, the same conditions are judged a second time on what the head's step in the batch changed: the tree before that step against the tree after it, with renames not followed, as for the diff. A condition that fails there and not on the diff gives that condition's verdict with reason `batch-step-rule`, whose detail names the condition, its path and the batch, for example `floor agents.md on <commit>`. The pull request is not merged on that batch; the owner decides, or the head is updated onto the base so that its diff shows what lands. This is judged only when the batch would otherwise merge the pull request, so such a pull request still takes part in a batch test, and in another one each time the base moves while it stays open: the pull requests behind it in the batch then need a batch of their own. A batch in the input that does not say what the step changed gives `blocked:batch` with `batch-change-missing`.

**Merging.** `merge` adds the line `Batch-Tested: <batch commit>` after the marker line of the squash commit, and the hook requires that line in a merge call for such a verdict. The line is the durable record of what was tested, and it is how the next evaluation finds the batch once the base tip is no longer the batch's base. Every evaluation on the lane also checks the base tip: when its message names a batch, the base's tree must be one that batch held after one of its heads. If it is not, GitHub's merge produced something the batch did not test, and every queue pull request gets `blocked:batch` with reason `batch-tree-mismatch` until another commit lands on the base. Two `Batch-Tested:` lines in the base tip's message give `batch-trailer-ambiguous`. A named commit that cannot be fetched is a failed query, as any other: the evaluation gives `blocked:input` with `collect-failed` and `tend` prints an error, whether the connection failed or the commit is gone. So keep the branch of the batch that merged last; if it is lost, the lane is free again once another commit lands on the base. A named commit that can be fetched but is not a batch the kit can recompute is not compared.

**Replay.** For a merged pull request, the evidence is the batch its merge commit names, which must still be fetchable. Its checks must have passed by the merge time, the first parent of the merge commit must hold the tree the batch held before the head, and the merge commit must hold the tree after it; otherwise the verdict is `blocked:batch` with `batch-tree-mismatch`, or `test:batch` when the merge commit names no usable batch. The change of the head's step in that batch is judged as it is live, so a replay shows a merge that landed an edit on a path or in a section the rules hold.

A failed check that passes when run again looks like a failing pull request: the batch is split, and a pull request can be sent to `fix` for a failure that is not its own. The kit does not run a batch twice.

## Audit a base branch

The gate decides merges; it does not see a push. Where the base branch has no branch protection, a session can still move it with `git push` or a REST write, and only a prompt rule or a hook stands in the way. `audit` reports afterwards whether that happened:

```sh
node src/cli.js audit --repo OWNER/REPO --base preview --from 0123456789abcdef0123456789abcdef01234567
```

It walks the first-parent history of `--base` from its tip back to the commit `--from`, which is not checked itself, and checks every commit on the way. A commit is in order when it is the merge commit of a merged pull request into that base, is not that pull request's own head, and was committed and signed by GitHub (`web-flow`, with a signature GitHub reports as verified), as GitHub's squash merges and merge commits are. It prints one JSON object and exits `0` without findings and `1` with any:

```json
{"repo": "OWNER/REPO", "base": "preview", "from": "<sha>", "tip": "<sha>", "checked": 125, "findings": [{"commit": "<sha>", "reason": "no-pull-request"}], "kit": "<sha>"}
```

| `reason` | What happened |
| --- | --- |
| `no-pull-request` | No merged pull request into the base has this commit as its merge commit: a direct push, or a file written through the contents API or the web editor. |
| `pushed-head` | The commit is the head of the pull request it merged: the base was moved to the head, which GitHub then shows as merged. `pr` names the pull request. |
| `not-made-by-github` | GitHub did not commit and sign it: a merge made elsewhere and pushed, which GitHub also shows as merged. `pr` names the pull request. |
| `start-not-in-history` | The walk reached a commit without parents and never met `--from`: the history of the base was rewritten, or `--from` was never on its first-parent history. Every commit on the way is checked and reported as well. |

`audit` takes `--repo`, `--base` and `--from` and no other option. It reads the GitHub API only (the tip of the branch, the commit list from that tip, the closed pull requests into the base), needs no clone, reads no manifest and writes nothing. A failed or unexpected answer gives `{"error": "collect-failed", ...}` and exit `1`, never a partial list; so does a `--from` more than 10,000 commits behind the tip.

Use a fixed `--from`: a commit on the first-parent history of the base from which every later commit came through a pull request, and audit the whole range each time. A caller that moves `--from` forward to the last audited tip no longer notices a rewrite of what lies before it.

What it does not tell:

- Whether a pull request that GitHub merged should have been merged. A session that calls GitHub's merge on a pull request the gate would hold leaves a commit that is in order here; `backtest` replays those merges. The two together cover a base branch: `audit` for what arrived without a GitHub merge, `backtest` for what GitHub merged.
- A base moved to GitHub's test merge of a pull request. For an open pull request GitHub keeps a merge commit of the base and the head that it made and signed itself (`refs/pull/N/merge`). A push of that commit to the base makes GitHub show the pull request as merged. If GitHub then records that commit as the pull request's merge commit, it is in order here, and `backtest` lists it only when the gate would have held the pull request. What GitHub records after such a push has not been observed on a real repository.
- A base moved back. `audit` reads the history the base has now, so a forced push to an earlier commit after `--from`, which only removes commits, gives no finding; nor does a branch that was deleted and created again at the same commit.

GitHub's repository activity list (`GET /repos/OWNER/REPO/activity?ref=refs/heads/BRANCH`) records every update of a branch with its kind (`pr_merge`, `push`, `force_push`, `branch_deletion`, `branch_creation`), which covers the last two points; `audit` does not read it.

A repository that lands pull requests by rebase or by a fast-forward push gets a finding for every such commit, so `audit` is of no use there.

## Install the hook

The hook blocks an agent's GitHub merge tool call unless the gate says `merge` for that pull request. It runs before the call, allows non-merge tools untouched, and never asks: it exits `0` to allow or `2` to block, with one line on stderr naming the verdict and its first reason. The call must also match the verdict: `expectedHeadSha` equal to the verdict's head, `merge_method` `squash`, and a `commit_message` that contains the lane marker (`Auto-Merged-By: ...`) as an exact line and, when the verdict's `merge` has a `batch`, the line `Batch-Tested: <that commit>`. Any failure blocks, including a missing manifest or kit commit, a `gh` or `git` error, a gate crash and malformed tool input. The merge tool is matched by name, `mcp__<server>__merge_pull_request`. A pull request whose head is not a queue branch gets its caller lane from the manifest: the lane whose `title_prefix` the pull request title starts with. The call's `commit_message` must then contain that lane's marker as an exact line, and a message with another lane's marker or none holds with `lane-marker-mismatch`. No matching prefix holds with `no-lane`. A title that starts with `[FAILED]` or `[NEEDS-DECISION]` matches no plain prefix, and a title that merely contains either still holds. Only the hook and `merge` select a lane this way; `evaluate`, `replay`, `backtest` and `check-paths` do not.

1. Copy [`examples/hook-bootstrap.mjs`](examples/hook-bootstrap.mjs) to `.claude/hooks/` in the consumer repository.
2. Merge [`examples/settings.json`](examples/settings.json) into the repository's `.claude/settings.json` and replace the kit URL. Keep `"onFailure": "block"` on every gate hook entry: without it a failing hook does not stop the call. The `permissions.deny` list closes the tools that skip the merge call: auto-merge, direct file writes and `gh pr merge`.
3. Pin the kit commit in `.agent-line/manifest.json` on the default branch. The bootstrap fetches that default branch from `origin`, fetches the pinned commit from the kit URL into a temporary directory, checks that the checkout is that commit and runs its `hook` command. It does not check that the commit is reachable from the kit's default branch.

Preconditions in the environment that runs the hook: Node.js 22 or newer on `PATH`; `gh` authenticated with read access to the repository; a clone of the consumer repository with `origin` set and enough history to find the merge base; and network access to the kit's Git URL. This is a guardrail against honest mistakes, not a security barrier, as described under the Phase 0 probe below.

## Configure policy

Copy the example manifest and set `kit` to the kit checkout’s 40-character commit SHA. Replace `check` with the exact GitHub Actions check-run name and adapt the base branch, freeze rule, and paths to your repository. Commit it as `.agent-line/manifest.json` on the target repository’s default branch. The gate reads that file from the fetched default branch even when the PR targets another branch. [Example manifest](examples/manifest.json)

The CLI validates the `kit` field’s format. Pin the kit checkout separately for reproducible runs. `checks: "none"` requires an owner decision. `codex_clean: "no_findings"` requires a review with no findings, while `"no_blocking"` allows advisory findings. Built-in holds cover changes such as GitHub workflow files, agent configuration, and dependency manifests. Path rules match case-insensitively. `*` matches within one path segment and a `**` segment matches zero or more segments. Extra path and content holds are configurable. `hold_on_line_change` uses literal text with optional anchors at the start (`^`) and end (`$`). `sections_only` takes entries of `{"glob": "docs/backlog.md", "sections": ["## Ready"]}`: in a matching file only the bodies of the listed sections may change, where a heading is any line that starts with `## `, even inside a code fence. Everything else must stay byte-identical, so an added, removed, renamed, duplicated or reordered heading line, or a changed final newline, holds, as does an added or deleted file, a carriage return, or an unreadable file. [Manifest validation](src/core/manifest.js) · [Content rules](src/core/content.js)

A queue lane reads `.agent-line/queue/<id>.md` from the evaluated base commit. A missing item, unreadable front matter, or `merge: owner` in the item holds the PR for the owner. For a workflow without queue branches, configure a lane with `"kind": "caller"` and pass its name with `--lane` when running `evaluate`. A caller lane may also declare `"title_prefix": "<string>"` (non-empty, one line, case-sensitive) for the hook to select it. No prefix may be a prefix of another lane's prefix, so at most one lane matches a title; see [Threat model](#threat-model) for the caller-lane boundary. A lane may set `"max_review_requests"` (a positive integer or `null`; absent means `null`). The request count is the number of pull request comments, by any author, whose body trimmed of surrounding whitespace is exactly `@codex review`. When the count reaches the cap and `fix:codex` would win the evaluation without the cap, the verdict is `hold:owner` with reason `review-cap` and detail `<count> >= <cap>`. The cap does not change any other verdict. In `replay`, comments created after the merge time do not count. A lane may also set `"max_fix_rounds"` (a positive integer or `null`; absent means `null`). The fix-round count is the number of lines that begin with `Review-fix-round:` in the output of `git log --first-parent --format=%B <merge base>..<head>`, so commits of a merged side branch do not count, and every line that begins with the prefix counts, not only a trailer. When the count reaches the cap and `fix:ci` or `fix:codex` would win the evaluation without either cap, the verdict is `hold:owner` with reason `fix-round-cap` and detail `<count> >= <cap>`; both cap reasons can appear together. The collector reads this log only when some lane of the manifest sets the cap, and an unreadable log blocks with `collect-failed`, for a pull request on a lane without the cap too. A kit from before either key rejects a manifest that sets it.

`evaluate`, `replay`, `backtest` and `check-paths` accept `--manifest FILE`, which takes precedence over the policy in Git. Treat the file as trusted policy and keep it under operator control, outside the PR checkout. In `replay`, pass a separately verified copy of the policy in effect at merge time when available. In `backtest`, the same supplied file applies to every PR, so use it to evaluate a proposed policy or a window with one verified policy version. By default, replay selects a manifest from the current default branch’s first-parent history using commit timestamps as an approximation.

## Interpret results and adopt the gate

A live `merge` verdict includes the expected head SHA and the suggested squash commit message. If you integrate it into a runner, evaluate immediately before merging and require the merge operation to match that head SHA. Handle `hold:*` as an escalation, `wait:*` as pending, `fix:*` as failed checks or review, `update:base` as a stale base, `test:batch` as a batch test to build, and `blocked:*` as a stop. Use `reasons` for the details. Start with manual evaluation and backtests to see how the policy behaves on your repository.

The CLI queries GitHub and fetches Git objects into temporary local refs. The fetch writes to the clone’s object store. The CLI leaves the worktree untouched, reads PR contents as Git objects, and performs no GitHub writes except the one squash merge of `merge` and the one branch push of `batch`. Merge execution, scheduling, hooks, and enforcement belong to the caller or repository configuration. Anyone with sufficient repository permissions can bypass the gate or change its inputs. A merge marker is a convention for auditing and lane selection. GitHub permissions and branch controls govern enforcement.

The Phase 0 probe ran in a cloud scheduled task on 2026-11-22 (Claude Code 2.1.330, one attached repository, limited network). Repository hooks fired for shell and GitHub tool calls. Exit code 2, a JSON deny, and a failing hook with `onFailure: "block"` each blocked the call; a failing hook without it did not. Variables of the cloud environment reached the hook. The session applied the hook settings of the branch checked out at the time, so a branch that predates the hook runs without it, and an agent that can write files can replace a hook. Treat the hook as a guardrail against honest mistakes, and use GitHub branch rules where a barrier is needed: the platform does not restrict which branch a task pushes to. A hook `ask` left the run waiting on a permission prompt until a person answered, so an unattended caller holds for the owner instead of asking. Anonymous reading of one pinned kit file at its raw URL worked. Fetching the pinned commit with `git fetch` also worked, but through the credentialed cloud Git proxy, so it is not anonymous. The archive address was refused. The merge and update-branch tools accept an expected head SHA; auto-merge and direct file writes do not, so deny those tools in the settings file. [Probe kit as run](https://github.com/yusaanthya/agent-pipeline-kit/tree/8d5e8f5936cbda8132209f015935b51285514685/probes/phase0)

Historical results are best-effort. Replay needs the PR head and a reachable merge commit and uses the merge commit’s first parent as the historical base. For a multi-commit PR merged by rebase, that parent can be an intermediate rebased commit. Replay can evaluate against that base without flagging the limitation in `limits`. Historical halt labels, freeze PR retargeting, and later review edits can also affect reconstruction. Inspect `limits` alongside each verdict. Backtest enumerates merged PRs, so use a separate audit if you also need to detect direct branch pushes.

## Threat model

State at this commit. The gate is a guardrail against honest agent mistakes: an agent that merges something it should not, edits a file it should not, or misreads a condition. It is not a barrier against a determined attacker, or an agent, with write access to the repository. Use GitHub branch rules where a barrier is needed. Compromise of the GitHub account, GitHub or the machine that runs the gate is out of scope.

**Inputs and their trust.**

- The manifest is read from the fetched default branch (or from `--manifest`, which the operator controls), never from the pull request. Whoever can change the default branch can change the policy.
- GitHub data (pull request state, check runs, comments, reviews, labels) is read through `gh` and git objects. Check runs count only from the GitHub Actions app. Codex review counts only from the trusted bot, bound to the exact head SHA.
- A batch branch is agent-writable, like every branch. The gate reads a batch only as git objects and recomputes every merge in it, so a batch whose content was edited by hand proves nothing. It does not check who pushed a batch, and the `Batch-Tested:` line of a commit message is written by whoever merges.
- On batch evidence the path and content rules are judged twice: on the pull request's diff and on what its step in the batch changed (see [Batch tests](#batch-tests)). Both must pass, so a rename or a moved heading on the base cannot carry an agent's edit past a rule.
- The title, body, commit messages and review comments are agent-writable. The gate reads the title only for the owner markers `[FAILED]` and `[NEEDS-DECISION]` and, in the hook and `merge`, to select a caller lane by `title_prefix`; `merge` also writes the title, followed by the pull request number, as the commit title of the merge. It reads the commit message only for the marker line, and the commit messages of the pull request only to count the `Review-fix-round:` lines when a lane sets `max_fix_rounds`. Agent-writable text is never executed or used to widen a decision.

**Prompt injection.** Text from issues, pull requests, reviews and comments can steer an agent. The gate never reads such text as policy and holds by default, so for any merge it evaluates, the selected lane's allowlist and checks still apply.

**Floor.** Paths such as workflow files, agent configuration, dependency manifests, git hooks and the pipeline's own files always hold for the owner, whatever the manifest says. The manifest adds holds and allowlists; it cannot remove a floor path. One exception is built in: on a queue lane, the item's own report (`.agent-line/reports/<id>.md`, matched exactly, case included) is exempt from the floor and from the lane's allowlist when it is added or modified as a regular file. Manifest hold paths, content rules and the mode and binary checks still apply to it, and deleting it holds. Symlinks, submodules, executables, type changes and binary files hold.

**Content rules.** `hold_on_add_delete`, `hold_on_line_change`, `keys_only`, `front_matter_only` and `sections_only` only add holds. An unreadable or oversized file holds. For `sections_only`, a heading is a line that starts with `## `, so changes outside the listed sections hold.

**Review-request cap.** `max_review_requests` only adds a hold. Comments by any author count, including the owner's.

**Fix-round cap.** `max_fix_rounds` only adds a hold. The agent writes the `Review-fix-round:` lines, so an agent that omits them undercounts; this is an accepted residual, like the other agent-writable inputs.

**`check-paths`.** It evaluates the change-set conditions for a commit with no pull request, so a runner can check its own commit before pushing. It never returns `merge`.

**PreToolUse hook.** It blocks a merge tool call unless the gate says `merge` and the call matches the verdict (head SHA, method, marker line). It fails closed: with `"onFailure": "block"` on every gate hook entry, a crash or a missing kit also blocks. The kit does not read environment variables. A consumer may gate the hook command in its settings on an environment variable so that only unattended sessions are gated; where that variable is missing the hook does not run, so it fails open. The Phase 0 probe showed the settings of the checked-out branch apply. A merge made through `gh api`, another HTTP client or a tool the matcher does not name does not pass the hook. The example settings deny auto-merge, direct file writes and `gh pr merge`. A consumer may keep `gh pr merge` allowed, for example because its owner's local review loop merges with it and the command cannot run in cloud sessions, and then that command, like `gh api`, does not pass the hook. An agent that can write files can change the hook settings.

**Caller-lane selection by title prefix.** The hook picks the caller lane from the title and requires that lane's marker in the merge call. An agent can change the title, so the title only selects among the consumer's own lanes, and each lane's allowlist and conditions still apply to the diff. The hook checks only the selected lane: disjoint allowlists stop a diff that belongs to one lane from passing under another, but a diff that fits only lane B passes as B whichever routine opened the pull request.

**`merge`.** It is the unattended merge path where a session has no merge tool. The kit holds one write to GitHub, the squash merge of the pull request named by `--repo` and `--pr`. The client builds that path from the validated repository and number, refuses any other path, and sends the body as JSON on standard input, never as `gh api -f` or `-F` fields, so a title that begins with `@` is not read as a file. It merges only when it runs from the pinned commit: the kit checkout must equal the manifest's `kit`, and an unreadable checkout counts as a mismatch. A merge made directly through `gh api`, another HTTP client or a tool the hook matcher does not name still passes no gate, as before.

**`batch`.** The kit's second write: one `git push`, without force, of a new `claude/batch-...` branch from the pinned kit commit only. It builds the commit with `git merge-tree` and `git commit-tree`, which work on objects: nothing is checked out. Two things of the clone still take part; see the residuals below. The required checks then run on that branch, so a workflow sees the merged code of several pull requests at once; this is the same exposure as CI on each pull request. A batch stands in for an up-to-date head only: every other condition is still evaluated on the pull request's own head.

**`audit`.** A detective control, not a preventive one: it reads the GitHub API and reports commits on a base branch that GitHub's own merge of a pull request did not make. It rests on three facts as GitHub answers them: the tip of the branch, each commit's parents, committer account and signature verdict, and each merged pull request's merge commit and head. A pushed commit cannot carry GitHub's signature, a commit GitHub wrote through the contents API or the web editor is no pull request's merge commit, and a base moved to a pull request's head has that head as its merge commit. One commit GitHub makes and signs outside a merge is not covered: the test merge it keeps for an open pull request; see the residuals below. It does not judge a merge GitHub made: a session that calls the merge endpoint on a pull request the gate would hold is found by `backtest`, not here. How GitHub records a merge commit that was made elsewhere and pushed has not been observed on a real repository; such a commit is reported as `no-pull-request` or as `not-made-by-github`, whichever way GitHub records it.

**Accepted residuals.** None is closed by the kit.

- A merge or push that does not pass the hook, including `gh api`, and a changed hook or manifest by someone who can write to the repository. `audit` reports such a push to a base branch afterwards; it does not stop it.
- A hook command gated on an environment variable does not run where the variable is missing, so the merge is not gated there.
- Recorded from the review of the batch change and not fixed, because the inputs have not been seen in a real run:
  - `git push` runs a `pre-push` hook if the clone has one, for example through `core.hooksPath`; `batch` does not pass `--no-verify`. A hook from the checked-out branch would run, and a failing one gives `batch-failed` on every run.
  - Two queue pull requests whose heads are the same commit: `batch` merges that commit twice, the gate rejects the result as `repeated-head`, and each run pushes one more branch. Claim commits make the heads of two items differ.
  - `git merge-tree` reads `.gitattributes` from the clone's worktree, and a merge driver runs if the clone's git configuration defines one. A `merge=` attribute there changes what merges cleanly, so the batch depends on what is checked out; a clone with other attributes judges the batch `tree-differs` and builds another.
- Recorded from the review of the `audit` command and not fixed, because the inputs have not been seen in a real run; both are described under [Audit a base branch](#audit-a-base-branch):
  - A base moved to GitHub's own test merge commit of an open pull request may give no finding.
  - A base moved back to an earlier commit, or deleted and created again, gives no finding.
- Between two merges of one batch the base holds a state that was tested only as part of the whole batch. If the rest of the batch never merges, that state stays until the next batch is tested on it.
- A flaky required check splits a batch and can send a pull request to `fix` for a failure that is not its own.
- One-call changes to gate inputs: un-drafting, removing a title marker, closing a halt issue, editing or deleting a Codex comment. The gate treats them as agent-writable inputs that can only remove a stop the owner set.
- The gate checks the diff at merge time. It does not protect against code that runs before the merge, such as a workflow a pull request changes and runs.
- Recorded from a 2026-11-24 review of 7d311ab..f4bbf2a and not fixed, because the inputs have not been seen in a real run:
  - R1: in a listed `sections_only` body, a line that looks like a heading but does not start with `## ` (a leading space, a tab, a setext underline, `#` or `###`, or text after U+2028) passes. A reader may take what follows as owner text.
  - R2: an unclosed code fence or `<!--` in a listed body passes and can make the following owner sections render wrongly on GitHub.
  - R3: a `## ` line inside a code fence counts as a heading. An owner section that holds a fence with `## Ready Nightly` makes the following owner text editable by triage.

## License

[MIT](LICENSE)
