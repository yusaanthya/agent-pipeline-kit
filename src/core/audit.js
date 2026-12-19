// The base audit: which commits on a branch did not come from a pull request
// merge that GitHub made. It reports after the fact and stops nothing.
// Pure: no I/O, no clock, no randomness.

/** The account GitHub commits its own merges with; such a commit carries GitHub's signature. */
export const GITHUB_COMMITTER = 'web-flow';

/**
 * @typedef {object} AuditCommit
 * @property {string} sha
 * @property {string[]} parents          first parent first
 * @property {string|null} committerLogin the GitHub account of the committer, as GitHub resolves it
 * @property {boolean} verified          GitHub's verdict on the commit's signature
 *
 * @typedef {object} AuditInput
 * @property {string} from               the commit the audit starts after; it is not checked itself
 * @property {string} tip                the tip of the base branch
 * @property {AuditCommit[]} commits     the commits the walk needs: from the tip along first parents
 *                                       down to `from`, or down to a commit without parents
 * @property {{number: number, mergeCommitSha: string|null, headSha: string}[]} pulls
 *           the merged pull requests whose base is the branch
 *
 * @typedef {{commit: string, reason: 'no-pull-request'|'pushed-head'|'not-made-by-github', pr?: number} |
 *           {commit: string, reason: 'start-not-in-history'}} Finding
 */

/**
 * Follows first parents from the tip toward `from` over the commits known so far.
 * The collector uses it to learn whether it has read enough, the audit to check each commit.
 * @param {string} tip
 * @param {string} from
 * @param {Map<string, AuditCommit>} bySha
 * @returns {{path: AuditCommit[], end: 'start'|'root'|'unknown', at: string}} `path` holds the commits
 *   from the tip on, without `from`. `end` says where the walk stopped: at `from`, at a commit
 *   without parents (the last of `path`), or at a commit `bySha` does not hold (`at` names it).
 *   Throws when the first parents loop.
 */
export function firstParentPath(tip, from, bySha) {
  const path = [];
  const seen = new Set();
  let at = tip;
  while (at !== from) {
    const commit = bySha.get(at);
    if (commit === undefined) return { path, end: 'unknown', at };
    if (seen.has(at)) throw new Error(`the first-parent history loops at ${at}`);
    seen.add(at);
    path.push(commit);
    if (commit.parents.length === 0) return { path, end: 'root', at };
    at = commit.parents[0];
  }
  return { path, end: 'start', at };
}

/**
 * Walks the first parents from the tip to `from` and checks every commit on the way.
 * A commit is in order when it is the merge commit of a merged pull request into the
 * branch, is not that pull request's own head, and was committed and signed by GitHub.
 *  - `no-pull-request`: no merged pull request has it as its merge commit (a direct push,
 *    or a commit written through the contents API).
 *  - `pushed-head`: it is the head of a pull request it merged: the branch was moved to
 *    the head, which GitHub then shows as merged. It names that pull request.
 *  - `not-made-by-github`: GitHub did not commit and sign it: a merge made elsewhere and pushed.
 *  - `start-not-in-history`: the walk ended at a commit without parents and never met
 *    `from`: the history was rewritten, or `from` was never on the branch.
 * When several pull requests fit a finding, it names the lowest number among them.
 * @param {AuditInput} input
 * @returns {{checked: number, findings: Finding[]}} findings newest first
 */
export function auditBase({ from, tip, commits, pulls }) {
  const merges = new Map();
  for (const pull of pulls) {
    if (typeof pull.mergeCommitSha !== 'string') continue;
    if (!merges.has(pull.mergeCommitSha)) merges.set(pull.mergeCommitSha, []);
    merges.get(pull.mergeCommitSha).push(pull);
  }
  const { path, end, at } = firstParentPath(tip, from, new Map(commits.map((c) => [c.sha, c])));
  if (end === 'unknown') throw new Error(`the audit has no facts for commit ${at}`);
  const lowest = (list) => Math.min(...list.map((p) => p.number));
  const findings = [];
  for (const commit of path) {
    const merged = merges.get(commit.sha) ?? [];
    if (merged.length === 0) {
      findings.push({ commit: commit.sha, reason: 'no-pull-request' });
      continue;
    }
    const heads = merged.filter((p) => p.headSha === commit.sha);
    if (heads.length > 0) findings.push({ commit: commit.sha, reason: 'pushed-head', pr: lowest(heads) });
    if (!(commit.committerLogin === GITHUB_COMMITTER && commit.verified === true)) {
      findings.push({ commit: commit.sha, reason: 'not-made-by-github', pr: lowest(merged) });
    }
  }
  if (end === 'root') findings.push({ commit: at, reason: 'start-not-in-history' });
  return { checked: path.length, findings };
}
