# Threat model

State at this commit. The gate is a guardrail against honest agent mistakes: an agent that merges something it should not, edits a file it should not, or misreads a condition. It is not a barrier against a determined attacker, or an agent, with write access to the repository. Use GitHub branch rules where a barrier is needed. Compromise of the GitHub account, GitHub or the machine that runs the gate is out of scope.

**Inputs and their trust.**

- The manifest is read from the fetched default branch (or from `--manifest`, which the operator controls), never from the pull request. Whoever can change the default branch can change the policy.
- GitHub data (pull request state, check runs, comments, reviews, labels) is read through `gh` and git objects. Check runs count only from the GitHub Actions app. Codex review counts only from the trusted bot, bound to the exact head SHA.
- The title, body, commit messages and review comments are agent-writable. The gate reads the title only for the owner markers `[FAILED]` and `[NEEDS-DECISION]`; `merge` also writes the title, followed by the pull request number, as the commit title of the merge. On a lane that merges through the merge queue, `merge` reads the body only for the marker line. It reads the merge commit message only to print its marker line in `replay` and `backtest`, and the commit messages of the pull request only to count the `Review-fix-round:` lines when a lane sets `max_fix_rounds`. Agent-writable text is never executed or used to widen a decision.

**Prompt injection.** Text from issues, pull requests, reviews and comments can steer an agent. The gate never reads such text as policy and holds by default, so for any merge it evaluates, the selected lane's allowlist and checks still apply.

**Floor.** Paths such as workflow files, agent configuration, dependency manifests, git hooks and the pipeline's own files always hold for the owner, whatever the manifest says. The manifest adds holds and allowlists; it cannot remove a floor path. One exception is built in: on a queue lane, the item's own report (`.agent-line/reports/<id>.md`, matched exactly, case included) is exempt from the floor and from the lane's allowlist when it is added or modified as a regular file. Manifest hold paths, content rules and the mode and binary checks still apply to it, and deleting it holds. Symlinks, submodules, executables, type changes and binary files hold.

**Content rules.** `hold_on_add_delete` and `hold_on_line_change` only add holds. An unreadable or oversized file holds.

**Fix-round cap.** `max_fix_rounds` only adds a hold. The agent writes the `Review-fix-round:` lines, so an agent that omits them undercounts; this is an accepted residual, like the other agent-writable inputs.

**`merge`.** It is the unattended merge path where a session has no merge tool. The kit holds one write to GitHub, the squash merge of the pull request named by `--repo` and `--pr`, or its enqueue on the queue route below. The client builds that path from the validated repository and number, refuses any other path, and sends the body as JSON on standard input, never as `gh api -f` or `-F` fields, so a title that begins with `@` is not read as a file. It merges only when it runs from the pinned commit: the kit checkout must equal the manifest's `kit`, and an unreadable checkout counts as a mismatch. A merge made directly through `gh api`, another HTTP client or a merge tool passes no gate.

**The merge queue route.** It uses REST only; the sessions that run the kit unattended are refused GraphQL. On a lane with `"merge": "queue"` the one write is `PUT .../pulls/N/merge-async`, built like the merge path from the validated repository and number, with the body as JSON on standard input; the result is read by a `uuid` that must have the form of a UUID before it enters a path. GitHub binds the request to the evaluated head and refuses it while required checks are pending or failing. The kit trusts the issue timeline's merge-queue events and their actor, and the times of the Actions check runs on the head, to decide whether a removal was of the current head and whether the queue made it. REST does not say why the queue removed a pull request: failed checks and a check timeout look the same, and both get `queue-failed`. It does not judge what lands: the queue builds the merge group on a base that may have moved, and the checks on that group are GitHub's ruleset and the repository's workflows, not the kit's. Left open:

- The marker lives in the body. A marker line left in the body of a pull request that someone else later merges, or enqueues, lands in that commit, and `backtest` then counts it as a kit merge.
- The body and the squash settings are checked when `merge` runs, and GitHub freezes the message when it builds the merge group. An edit of the body, or of the settings or the ruleset, in between changes what lands.
- The kit does not act on owner signals set after the enqueue: a halt issue, a draft, a `[NEEDS-DECISION]` title, `merge: owner` in the queue item or a blocking Codex finding. It evaluates at hand-off and never dequeues, the same reason that excludes `freeze_while_open`. Whether GitHub itself dequeues on any of them, for example a pull request converted to draft, has not been observed.
- The cycle of update, enqueue, queue failure and update again has no cap while the base keeps moving. This is how the route is built, not an unobserved input.
- `merged_by` of a queued merge is the account that enqueued, the same for the kit and for a person.
- The removal rule reads check-run times: a commit that already had check runs before the removal, pushed to the pull request after it, counts as removed and holds. A push while the pull request is queued cannot happen: GitHub refuses it.

**`audit`.** A detective control, not a preventive one: it reads the GitHub API and reports commits on a base branch that GitHub's own merge of a pull request did not make. It rests on three facts as GitHub answers them: the tip of the branch, each commit's parents, committer account and signature verdict, and each merged pull request's merge commit and head. A pushed commit cannot carry GitHub's signature, a commit GitHub wrote through the contents API or the web editor is no pull request's merge commit, and a base moved to a pull request's head has that head as its merge commit. One commit GitHub makes and signs outside a merge is not covered: the test merge it keeps for an open pull request; see the residuals below. It does not judge a merge GitHub made: a session that calls the merge endpoint on a pull request the gate would hold is found by `backtest`, not here. How GitHub records a merge commit that was made elsewhere and pushed has not been observed on a real repository; such a commit is reported as `no-pull-request` or as `not-made-by-github`, whichever way GitHub records it.

**Accepted residuals.** None is closed by the kit.

- A merge or push that does not go through `merge`, including `gh api`, and a changed manifest by someone who can write to the repository. `audit` reports such a push to a base branch afterwards; it does not stop it.
- One-call changes to gate inputs: un-drafting, removing a title marker, closing a halt issue, editing or deleting a Codex comment. The gate treats them as agent-writable inputs that can only remove a stop the owner set.
- The gate checks the diff at merge time. It does not protect against code that runs before the merge, such as a workflow a pull request changes and runs.

**Recorded from reviews.** Not fixed, because the inputs have not been seen in a real run.

- Recorded from the review of the `audit` command and not fixed, because the inputs have not been seen in a real run; both are described under [Audit a base branch](audit.md#audit-a-base-branch):
  - A base moved to GitHub's own test merge commit of an open pull request may give no finding.
  - A base moved back to an earlier commit, or deleted and created again, gives no finding.
- Recorded from the review of the README diagram check and not fixed, because no diagram has been written that way; the check is [the documentation checks](../test/docs.test.js):
  - A command named anywhere but the first `kit commands:` label of the diagram is not compared with the commands the CLI accepts.
  - A branch prefix outside `claude/` is not compared with the queue branch pattern.
- Recorded from the review of the merge queue route and not fixed, because no real run has produced it: the removal rule assumes a queued head had an Actions check run before it was queued. That holds for an enqueue by `merge`, whose verdict needed one. If the ruleset requires no Actions check on the pull request head (checks only on the merge group, from another app or as commit statuses), a person or auto-merge can enqueue a head before its Actions runs start; when the owner then removes it and those runs start later, the removal reads as one before a push, and `merge` can enqueue the head again.
- Recorded from the review of the merge queue route and not fixed, because no real run has produced these inputs:
  - Not observed: whether the queue's account removes a pull request that stays open for anything other than failed or timed-out checks. Such a removal would get the `queue-failed` treatment.
  - A removal whose actor or time cannot be read holds for the owner for good, also after new heads are pushed, until someone enqueues or dequeues the pull request by hand, because nothing later replaces that event. Recorded, not changed.
  - Not observed: whether closing a queued pull request emits `removed_from_merge_queue`. If it does not, a reopened pull request stays `wait:queue` until it is queued or dequeued by hand.
- `pick` gives one Git process 120 seconds to read all distinct queue items. On a slow filesystem, the batch could time out even if each item would fit its own 120-second limit. A timeout stops collection before selection.
- Recorded from the review of `evidence` and of the `codex_clean` stance of `decide` and not fixed, because no consumer has adopted either yet. Both must be settled when the first one does; the fields are described under [Evidence without authority](gate.md#evidence-without-authority) and [Advisory findings in `decide`](gate.md#advisory-findings-in-decide):
  - `evidence`, like the gate, does not read review threads, so an advisory Codex finding that nobody answered passes.
  - A finding that Codex puts in a review body has no thread, so the thread count that `decide` gets from its caller cannot include it, and under `no_blocking` nothing asks for an answer to it.
