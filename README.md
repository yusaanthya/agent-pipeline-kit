# agent-pipeline-kit

A command-line tool for coding-agent pipelines on GitHub: a merge gate, and the queue steps of an unattended run. It evaluates a pull request against repository policy, GitHub Actions checks, and Codex review evidence for the PR head, tends the open queue pull requests, and picks the next queue item. Use it before a merge, in each run of a queue, or to audit merged pull requests.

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

**Pull request states in the target workflow.** These transitions describe actions taken by the caller and owner. The diagram omits `update:base` and `blocked:*`.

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

Use Node.js 22 or newer, Git, and an authenticated GitHub CLI (`gh`) with read access to the target repository, and write access for `merge`. Use a trusted local clone of the target repository with `origin` pointing to that same repository and enough history to resolve the relevant commits. There are no npm dependencies to install.

Run from the kit checkout and replace the repository, PR number, clone path, and dates with your own values. These commands assume a configured queue lane targeting `preview`. For live evaluation, pick an open PR with a `claude/item-<id>` head. For replay, pick a merged PR.

```sh
node src/cli.js evaluate --repo OWNER/REPO --pr 123 --repo-dir /path/to/repo
node src/cli.js replay --repo OWNER/REPO --pr 122 --repo-dir /path/to/repo
node src/cli.js backtest --repo OWNER/REPO --repo-dir /path/to/repo --since 2026-11-01 --until 2026-11-08 --base preview
node src/cli.js check-paths --repo OWNER/REPO --repo-dir /path/to/repo --base main --head 0123456789abcdef0123456789abcdef01234567 --lane nightly
node src/cli.js merge --repo OWNER/REPO --pr 123 --repo-dir /path/to/repo
npm test
```

- `evaluate` checks a live PR. Pass `--lane` for a caller lane. A configured queue lane is inferred from a `claude/item-<id>` head branch.
- `replay` reconstructs a verdict for one merged PR. A caller lane is inferred from an exact `Auto-Merged-By:` line in the merge commit message that identifies one configured caller lane. Before cutover, configure every merging routine to stamp the lane of the PR it merges, including when another routine handles that lane.
- `backtest` runs replay for PRs merged from `--since` inclusive to `--until` exclusive. The optional `--base` filters by target branch. It emits one JSON line per PR and a final summary. `anomalies` lists marked merges with a verdict other than `merge`, and `unmarkedNotMerge` lists such verdicts on unmarked merges. PRs whose evidence collection failed appear in both lists because their marker is unknown.
- `check-paths` reports whether the change-set conditions of `evaluate` would hold a head commit that has no pull request, such as an unpushed commit in the clone, against a base branch fetched from `origin`. It checks nothing else, so the result is `clear` or a `hold:*` or `blocked:*` result, never `merge`. Without `--lane` the lane conditions are skipped. `--item ID` with a queue lane exempts that item's own report.
- `merge` is the unattended merge path for a session that has no merge tool. It takes `--repo`, `--pr` and `--repo-dir` and no other option, so `--lane` and `--manifest` are usage errors. It evaluates the pull request as the hook does for a merge call whose `commit_message` is exactly the selected lane's marker: the manifest comes from the default branch, a queue lane from the `claude/item-<id>` head, otherwise the caller lane whose `title_prefix` the title starts with. When the verdict is `merge` and the commit of the kit checkout that runs the command equals the `kit` of that manifest, it makes one call, `PUT /repos/OWNER/NAME/pulls/N/merge`, with `merge_method` the verdict's method, `sha` the verdict's `expectedHeadSha`, `commit_title` the pull request title followed by ` (#N)`, as GitHub's own squash merge writes it, and `commit_message` the verdict's marker line. It does not retry. It prints one JSON object: the verdict's fields plus `kit` and `merged`, and exits `0` only after a merge. When GitHub answers `merged: true` with a 40-character `sha`, `merged` is `true`, `mergeCommit` is that SHA, and the result has no `reason`. In every other case `merged` is `false` and it exits `1`. For a verdict other than `merge` nothing is written, and `reasons` say why. For a kit checkout that is not the pinned commit, or whose commit cannot be read, nothing is written and `reason` is `kit-mismatch`. For a failed write, or an answer that does not report a merge, `reason` is `merge-failed`. `detail` names the failure. A write that times out after GitHub merged the pull request also reports `merged: false`, so look at the pull request before you run it again.

`evaluate` and `replay` emit a JSON object and exit `0` for `merge` or `1` for any other verdict. `merge` exits `0` only when it merged the pull request and `1` otherwise. `check-paths` exits `0` for `clear` and `1` otherwise. `backtest` exits `0` after producing a summary even if it found anomalies, so inspect the JSON. It exits `1` if collecting the PR list fails. Invalid arguments exit `2`.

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

Two read-only commands for the queue steps of an unattended run. Each takes `--repo` and `--repo-dir` and no other option, reads the manifest from the fetched default branch, makes no GitHub write, deletes the temporary refs it fetched and prints one JSON object with the `kit` commit. Every answer exits `0`, `none` and `stop` included. A query that fails or cannot be evaluated gives no partial answer: it prints `{"error": "<code>", "detail": "...", "kit": "..."}` and exits `1`. Invalid arguments exit `2`.

```sh
node src/cli.js tend --repo OWNER/REPO --repo-dir /path/to/repo
node src/cli.js pick --repo OWNER/REPO --repo-dir /path/to/repo
```

**`tend`** lists the open pull requests of the queue lane (head `claude/item-<id>` in the repository, base the lane's `base`), oldest first, evaluates each as `evaluate` does, and answers with the first one whose verdict asks for a changing action:

```json
{"action": "fix", "pr": 12, "headSha": "<sha>", "verdict": "fix:ci", "reasons": [{"verdict": "fix:ci", "code": "check-failed", "detail": "check"}], "skipped": [{"pr": 9, "verdict": "hold:owner", "reasons": [{"verdict": "hold:owner", "code": "draft"}]}], "kit": "<sha>"}
```

| Verdict | `action` |
| --- | --- |
| `merge` | `merge` |
| `fix:ci` or `fix:codex` | `fix` |
| `update:base` | `update` |
| a reason `fix-round-cap` or `review-cap` | `mark`, with `note`, the text the run writes when it marks the pull request for the owner |
| any other `hold:*`, `blocked:*` or `wait:*` | none: the pull request is listed in `skipped` and the next one is evaluated |

When no pull request needs an action, the answer is `{"action": "none", "skipped": [...]}`, so a lane with `auto_merge` false always gives `none`. A reason `collect-failed` is an error, never a skip. `tend` does not decide when a review is requested.

**`pick`** answers whether the run may claim, and which item:

- `{"action": "stop", "reason": "<reason>", "detail": "..."}`. `claim-in-progress`: a branch with a `claude/item-` head and no pull request from it in any state, whose tip commit's committer date is under 3 hours old. `orphaned-claim`: such a branch 3 hours old or older; it is reported before a claim in progress, and both before the cap. `open-cap`: the repository's open `claude/item-` pull requests, into any base, have reached the lane's `max_open`.
- `{"action": "item", "id": "<id>", "base": "<lane base>", "baseSha": "<sha>", "skipped": [...]}`: claim that item at that base commit.
- `{"action": "none", "reason": "waiting" | "empty", "skipped": [...]}`. `waiting`: an unclaimed ready item is blocked only by an unmerged dependency. `empty`: no unclaimed ready item can ever be selected.

The items are the `*.md` files in `.agent-line/queue/` at the base tip. In a shallow clone, `pick` deepens the base history with `git fetch --unshallow` before reading it. The kit checks what it uses: the file name is `<id>.md`; the front matter is well formed (`key: value` lines, no repeated key); `id` is lowercase letters and digits in hyphen-separated groups; `status` is lowercase words joined by hyphens, such as `ready` or `needs-art`; `created` is an ISO 8601 time with a zone; `dependsOn`, when present, is a flow list of existing ids, with or without quotes (`[a-b, c]`, `["a-b"]`, `[]`); `merge`, when present, is `runner` or `owner`; the body has exactly the headings `## Goal`, `## Acceptance criteria` and `## Out of scope`. Other keys are ignored. An item is claimed when the branch `claude/item-<id>` exists in the repository or a pull request from that branch of the repository exists in any state; forks never count. `pick` selects, among valid, unclaimed items with `status: ready`, the earliest `created` (compared as instants), then the lowest `id`, whose dependencies are all satisfied. A dependency is satisfied when its pull request is merged into the lane's base and no later commit on the base reverts it: a message containing `Reverts OWNER/REPO#<n>`, or a title that starts with `Revert "<title>"` or with `Revert "<title> (#`, where `<title>` is that pull request's title. An item can never be selected when its file or something in its `dependsOn` chain is invalid, is unclaimed and not `ready`, was closed without merging into the base, was reverted, or forms a cycle. `skipped` lists each invalid item (`invalid`) and each unclaimed ready item with an unmet dependency (`dependency-unmerged`, `dependency-invalid`, `dependency-not-ready`, `dependency-closed`, `dependency-reverted` or `dependency-cycle`), with the item where the chain fails in `detail`.

A queue lane may set `"max_open"` (a positive integer); without it `pick` has no open cap. A kit from before `max_open` rejects a manifest that sets it.

One run, in outline:

1. Run `tend`. On an action, act on that pull request as the repository's procedure says; after pushing a fix or an update, request a review. On `none`, go on.
2. Return to a clean checkout of the base: abort an unfinished merge, discard uncommitted and untracked files, and check out the base.
3. Run `pick`.
4. On `item`, claim it: push `claude/item-<id>` at `baseSha` with one empty commit, without force. A rejected push means another run claimed it.

What a run does after each `stop` reason, after `none`, and after an error is the repository's decision.

## Install the hook

The hook blocks an agent's GitHub merge tool call unless the gate says `merge` for that pull request. It runs before the call, allows non-merge tools untouched, and never asks: it exits `0` to allow or `2` to block, with one line on stderr naming the verdict and its first reason. The call must also match the verdict: `expectedHeadSha` equal to the verdict's head, `merge_method` `squash`, and a `commit_message` that contains the lane marker (`Auto-Merged-By: ...`) as an exact line. Any failure blocks, including a missing manifest or kit commit, a `gh` or `git` error, a gate crash and malformed tool input. The merge tool is matched by name, `mcp__<server>__merge_pull_request`. A pull request whose head is not a queue branch gets its caller lane from the manifest: the lane whose `title_prefix` the pull request title starts with. The call's `commit_message` must then contain that lane's marker as an exact line, and a message with another lane's marker or none holds with `lane-marker-mismatch`. No matching prefix holds with `no-lane`. A title that starts with `[FAILED]` or `[NEEDS-DECISION]` matches no plain prefix, and a title that merely contains either still holds. Only the hook and `merge` select a lane this way; `evaluate`, `replay`, `backtest` and `check-paths` do not.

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

A live `merge` verdict includes the expected head SHA and the suggested squash commit message. If you integrate it into a runner, evaluate immediately before merging and require the merge operation to match that head SHA. Handle `hold:*` as an escalation, `wait:*` as pending, `fix:*` as failed checks or review, `update:base` as a stale base, and `blocked:*` as a stop. Use `reasons` for the details. Start with manual evaluation and backtests to see how the policy behaves on your repository.

The CLI queries GitHub and fetches Git objects into temporary local refs. The fetch writes to the clone’s object store. The CLI leaves the worktree untouched, reads PR contents as Git objects, and performs no GitHub writes except the one squash merge of `merge`. Merge execution, scheduling, hooks, and enforcement belong to the caller or repository configuration. Anyone with sufficient repository permissions can bypass the gate or change its inputs. A merge marker is a convention for auditing and lane selection. GitHub permissions and branch controls govern enforcement.

The Phase 0 probe ran in a cloud scheduled task on 2026-11-22 (Claude Code 2.1.330, one attached repository, limited network). Repository hooks fired for shell and GitHub tool calls. Exit code 2, a JSON deny, and a failing hook with `onFailure: "block"` each blocked the call; a failing hook without it did not. Variables of the cloud environment reached the hook. The session applied the hook settings of the branch checked out at the time, so a branch that predates the hook runs without it, and an agent that can write files can replace a hook. Treat the hook as a guardrail against honest mistakes, and use GitHub branch rules where a barrier is needed: the platform does not restrict which branch a task pushes to. A hook `ask` left the run waiting on a permission prompt until a person answered, so an unattended caller holds for the owner instead of asking. Anonymous reading of one pinned kit file at its raw URL worked. Fetching the pinned commit with `git fetch` also worked, but through the credentialed cloud Git proxy, so it is not anonymous. The archive address was refused. The merge and update-branch tools accept an expected head SHA; auto-merge and direct file writes do not, so deny those tools in the settings file. [Probe kit as run](https://github.com/yusaanthya/agent-pipeline-kit/tree/8d5e8f5936cbda8132209f015935b51285514685/probes/phase0)

Historical results are best-effort. Replay needs the PR head and a reachable merge commit and uses the merge commit’s first parent as the historical base. For a multi-commit PR merged by rebase, that parent can be an intermediate rebased commit. Replay can evaluate against that base without flagging the limitation in `limits`. Historical halt labels, freeze PR retargeting, and later review edits can also affect reconstruction. Inspect `limits` alongside each verdict. Backtest enumerates merged PRs, so use a separate audit if you also need to detect direct branch pushes.

## Threat model

State at this commit. The gate is a guardrail against honest agent mistakes: an agent that merges something it should not, edits a file it should not, or misreads a condition. It is not a barrier against a determined attacker, or an agent, with write access to the repository. Use GitHub branch rules where a barrier is needed. Compromise of the GitHub account, GitHub or the machine that runs the gate is out of scope.

**Inputs and their trust.**

- The manifest is read from the fetched default branch (or from `--manifest`, which the operator controls), never from the pull request. Whoever can change the default branch can change the policy.
- GitHub data (pull request state, check runs, comments, reviews, labels) is read through `gh` and git objects. Check runs count only from the GitHub Actions app. Codex review counts only from the trusted bot, bound to the exact head SHA.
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

**Accepted residuals.** None is closed by the kit.

- A merge or push that does not pass the hook, including `gh api`, and a changed hook or manifest by someone who can write to the repository.
- A hook command gated on an environment variable does not run where the variable is missing, so the merge is not gated there.
- One-call changes to gate inputs: un-drafting, removing a title marker, closing a halt issue, editing or deleting a Codex comment. The gate treats them as agent-writable inputs that can only remove a stop the owner set.
- The gate checks the diff at merge time. It does not protect against code that runs before the merge, such as a workflow a pull request changes and runs.
- Recorded from a 2026-11-24 review of 7d311ab..f4bbf2a and not fixed, because the inputs have not been seen in a real run:
  - R1: in a listed `sections_only` body, a line that looks like a heading but does not start with `## ` (a leading space, a tab, a setext underline, `#` or `###`, or text after U+2028) passes. A reader may take what follows as owner text.
  - R2: an unclosed code fence or `<!--` in a listed body passes and can make the following owner sections render wrongly on GitHub.
  - R3: a `## ` line inside a code fence counts as a heading. An owner section that holds a fence with `## Ready Nightly` makes the following owner text editable by triage.

## License

[MIT](LICENSE)
