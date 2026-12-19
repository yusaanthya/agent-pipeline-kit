# Audit a base branch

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
