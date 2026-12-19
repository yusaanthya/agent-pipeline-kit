# Tend and pick a queue

Two read-only commands for the queue steps of an unattended run; a third, `batch`, pushes one branch and is described under [Batch tests](batch.md#batch-tests). `tend` and `pick` each take `--repo` and `--repo-dir` and no other option, read the manifest from the fetched default branch, make no GitHub write, delete the temporary refs they fetched and print one JSON object with the `kit` commit. Every answer exits `0`, `none` and `stop` included. A query that fails or cannot be evaluated gives no partial answer: it prints `{"error": "<code>", "detail": "...", "kit": "..."}` and exits `1`. Invalid arguments exit `2`.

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

A queue lane may set `"max_open"` (a positive integer); without it `pick` has no open cap. A kit from before `max_open` rejects a manifest that sets it. A queue lane may also set `"max_batch"` (an integer from 1 to 64; a caller lane may not), which turns on [batch tests](batch.md#batch-tests); a kit from before `max_batch` rejects a manifest that sets it.

One run, in outline:

1. Run `tend`. On an action, act on that pull request as the repository's procedure says; after pushing a fix or an update, request a review. On `batch`, run `batch`. On `none`, go on. Right after a merge GitHub has not yet computed whether the other pull requests still merge cleanly, so they give `wait:mergeable` for a short time.
2. Return to a clean checkout of the base: abort an unfinished merge, discard uncommitted and untracked files, and check out the base.
3. Run `pick`.
4. On `item`, claim it: push `claude/item-<id>` at `baseSha` with one empty commit, without force. A rejected push means another run claimed it.

What a run does after each `stop` reason, after `none`, and after an error is the repository's decision.
