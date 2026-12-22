# Offline interactive review

Run from the kit checkout with Node 22 or newer. The package also exposes
`src/pr-review.js` as `pr-review` when installed. The package-name alias
keeps `npm exec` pointing to the existing gate when no binary is specified.

```sh
node src/pr-review.js decide --snapshot examples/pr-review/snapshot.json
node src/pr-review.js replay --cases examples/pr-review/cases
```

The first example returns `ready`. The second checks an owner-only queue
change with the same passing checks. It returns `handoff` with zero mismatches.
Both commands print one JSON object. Usage errors, unreadable files, malformed
JSON or invalid case metadata exit 2 with a diagnostic on stderr.

## Prepare a snapshot

Start from [snapshot.json](snapshot.json). A trusted caller supplies the facts
for one decision at one point in time. The CLI performs no collection,
authentication, writes, polling or retries. Anyone who can edit the file can
change the answer. Never feed the output to a merge command as authorization.
Use the repository's normal policy and recheck the live PR before acting.

| Field | Source and meaning |
| --- | --- |
| `schema`, `repo`, `number` | Version 1, owner/name and positive PR number. |
| `state`, `draft`, `mergeable` | `open`, `closed` or `merged`. Use booleans for draft and mergeability, or null for unknown mergeability. |
| `headSha`, `baseRef`, `baseSha` | PR head, target branch and its current tip. Use full lowercase Git SHAs. Check the actual branch tip separately from the merge base. |
| `complete` | Set true only after verifying the inputs belong to the same PR and revision, including all pages. Set false on partial reads. |
| `files` | Nonempty list of repository-relative paths from the effective PR diff. Include both sides of renames. |
| `policy` | Operator-supplied `baseRef`, `ownerOnly` globs using the kit's path matcher, nonempty `requiredChecks`, and optional `codex_clean`. Take the interactive rules from the trusted base. This separate profile does not import the unattended lane's defaults or path floor. |
| `intent` | `merge` only when the caller established a valid request for this PR. Use `review` otherwise. A request cannot override an owner-only path. |
| `review` | The independent review's `headSha`, `baseSha` and count of open `blockers`. Omit or use null when review is still needed. |
| `approvals`, `unresolvedThreads` | `satisfied` (including no approval required), `pending` or `changes_requested`, plus a nonnegative unresolved thread count. |
| `checks` | Normalize each trusted check run or commit status to `name`, `headSha`, and `status` of `success`, `failure` or `pending`. Supply the latest result per name and SHA after checking the expected provider. Duplicate current results for a required check block. |
| `codex` | GitHub REST-shaped arrays of issue `comments`, inline `reviewComments` and `reviews`. Include user ID, login and body, original and current commits for inline findings, and commit and state for reviews. Preserve the bot summary markers. The kit checks bot identity and the reviewed SHA, and judges the review with the same function as the gate. |

This profile evaluates the code review only. If separate security checks
are required, include them in the policy and supply their verified results
as checks. A security review embedded in the bot summary is not evaluated.

## Findings of P2 and below

`policy.codex_clean` takes the manifest's field and its one value. Copy it from
the repository's manifest if the repository's rules let advisory findings pass.

- Absent: strict. Any finding of the current head returns `fix`.
- `"no_blocking"`: a P2 or P3 finding alone does not return `fix`. Each finding
  must still be answered: an unresolved thread returns `fix`, so count every
  open thread in `unresolvedThreads`.
- Any other value is `blocked` with `invalid-policy`.

P0, P1, requested changes, an unknown priority and unclear evidence stop under both.

## Interpret a decision

`decide` returns identity, `action`, `evidence`, `authority` and ordered
`reasons`. It exits 0 only for `ready` and 1 for the other actions.
Evidence and authority are separate. A technically clean review can still
require the owner.

| Action | Interpretation |
| --- | --- |
| `blocked` | Invalid or incomplete snapshot, unexpected target or conflicting evidence. |
| `stop` | Already closed or merged. |
| `review` | Review missing or the head or base tip has changed. Recompute the diff. |
| `fix` | Investigate failures, conflicts, outstanding threads or findings. |
| `wait` | Pending approval, required checks, mergeability or current bot verdict. |
| `handoff` | Passing evidence with a draft, review-only request or owner-only path. |
| `ready` | The supplied interactive conditions pass. No action has been taken. |

## Replay a labelled directory

Put one [case](cases/queue.json) per regular `.json` file directly in a
directory. Replay reads in filename order. Give each case a unique `id`,
a `source` of `historical` or `synthetic`, a `snapshot`, and an `expected`
action based on the policy at the time. Use null for an unknown label.
A later merge alone cannot establish that earlier permission existed.
Use an optional `note` to record gaps or the basis for a label.

An optional `skillActions` array holds observed actions on that **same**
snapshot in run order. A different head, authorization or set of checks
requires a new case. Replay does not run a model. Missing observations
contribute no skill scores. Restrict comparisons to cases with observations
if the CLI and skill denominators differ.

`results` shows each recommendation and its reasons. `summary.mismatches`
counts first CLI actions that disagree with a known label. Replay exits 1
on any such mismatch and 0 otherwise. Inspect the labelled counts even on
success. Each source has separate CLI and skill metrics with count, denominator
and rate. An empty denominator gives a null rate.

- Accuracy measures exact first-action matches on labelled cases.
- False allows count `ready` among cases labelled with any other action.
- False blocks count any other action among cases labelled `ready`.
- Consistency counts cases where all observed actions agree among cases with
  at least two observations, including unlabelled cases. The CLI evaluates
  each snapshot twice. Each case counts once. Consistency measures agreement,
  even if both answers are wrong.

These are descriptive checks of decision logic. They do not measure how many
bugs a reviewer found or establish a production error rate.
