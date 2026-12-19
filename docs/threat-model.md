# Threat model

State at this commit. The gate is a guardrail against honest agent mistakes: an agent that merges something it should not, edits a file it should not, or misreads a condition. It is not a barrier against a determined attacker, or an agent, with write access to the repository. Use GitHub branch rules where a barrier is needed. Compromise of the GitHub account, GitHub or the machine that runs the gate is out of scope.

**Inputs and their trust.**

- The manifest is read from the fetched default branch (or from `--manifest`, which the operator controls), never from the pull request. Whoever can change the default branch can change the policy.
- GitHub data (pull request state, check runs, comments, reviews, labels) is read through `gh` and git objects. Check runs count only from the GitHub Actions app. Codex review counts only from the trusted bot, bound to the exact head SHA.
- A batch branch is agent-writable, like every branch. The gate reads a batch only as git objects and recomputes every merge in it, so a batch whose content was edited by hand proves nothing. It does not check who pushed a batch, and the `Batch-Tested:` line of a commit message is written by whoever merges.
- On batch evidence the path and content rules are judged twice: on the pull request's diff and on what its step in the batch changed (see [Batch tests](batch.md#batch-tests)). Both must pass, so a rename or a moved heading on the base cannot carry an agent's edit past a rule.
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
- Between two merges of one batch the base holds a state that was tested only as part of the whole batch. If the rest of the batch never merges, that state stays until the next batch is tested on it.
- A flaky required check splits a batch and can send a pull request to `fix` for a failure that is not its own.
- One-call changes to gate inputs: un-drafting, removing a title marker, closing a halt issue, editing or deleting a Codex comment. The gate treats them as agent-writable inputs that can only remove a stop the owner set.
- The gate checks the diff at merge time. It does not protect against code that runs before the merge, such as a workflow a pull request changes and runs.

**Recorded from reviews.** Not fixed, because the inputs have not been seen in a real run.

- Recorded from the review of the batch change and not fixed, because the inputs have not been seen in a real run:
  - `git push` runs a `pre-push` hook if the clone has one, for example through `core.hooksPath`; `batch` does not pass `--no-verify`. A hook from the checked-out branch would run, and a failing one gives `batch-failed` on every run.
  - Two queue pull requests whose heads are the same commit: `batch` merges that commit twice, the gate rejects the result as `repeated-head`, and each run pushes one more branch. Claim commits make the heads of two items differ.
  - `git merge-tree` reads `.gitattributes` from the clone's worktree, and a merge driver runs if the clone's git configuration defines one. A `merge=` attribute there changes what merges cleanly, so the batch depends on what is checked out; a clone with other attributes judges the batch `tree-differs` and builds another.
- Recorded from the review of the `audit` command and not fixed, because the inputs have not been seen in a real run; both are described under [Audit a base branch](audit.md#audit-a-base-branch):
  - A base moved to GitHub's own test merge commit of an open pull request may give no finding.
  - A base moved back to an earlier commit, or deleted and created again, gives no finding.
- Recorded from a 2026-11-24 review of 7d311ab..f4bbf2a and not fixed, because the inputs have not been seen in a real run:
  - R1: in a listed `sections_only` body, a line that looks like a heading but does not start with `## ` (a leading space, a tab, a setext underline, `#` or `###`, or text after U+2028) passes. A reader may take what follows as owner text.
  - R2: an unclosed code fence or `<!--` in a listed body passes and can make the following owner sections render wrongly on GitHub.
  - R3: a `## ` line inside a code fence counts as a heading. An owner section that holds a fence with `## Ready Nightly` makes the following owner text editable by triage.
