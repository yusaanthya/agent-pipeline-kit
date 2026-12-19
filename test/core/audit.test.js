import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditBase, GITHUB_COMMITTER } from '../../src/core/audit.js';

const sha = (n) => String(n).padStart(40, '0');
const made = (n, parents) => ({ sha: sha(n), parents: parents.map(sha), committerLogin: GITHUB_COMMITTER, verified: true });
const pushed = (n, parents, extra = {}) => ({ sha: sha(n), parents: parents.map(sha), committerLogin: 'agent', verified: false, ...extra });
const pull = (number, merge, head) => ({ number, mergeCommitSha: merge === null ? null : sha(merge), headSha: sha(head) });
const audit = (tip, commits, pulls, from = 1) => auditBase({ from: sha(from), tip: sha(tip), commits, pulls });

// 1 is the start. 2 is a squash merge, 3 a merge commit whose second parent is the head 30.
const history = [made(2, [1]), made(3, [2, 30]), pushed(30, [1])];
const merges = [pull(11, 2, 20), pull(12, 3, 30)];

test('audit: squash merges and merge commits GitHub made / no finding, and the start itself is not checked', () => {
  assert.deepEqual(audit(3, history, merges), { checked: 2, findings: [] });
  assert.deepEqual(audit(1, [], []), { checked: 0, findings: [] });
});

test('audit: a commit on the base that is no merge commit of a merged pull request / no-pull-request, whoever signed it', () => {
  assert.deepEqual(audit(4, [...history, pushed(4, [3])], merges).findings, [{ commit: sha(4), reason: 'no-pull-request' }]);
  // A commit written through the contents API carries GitHub's signature and still has no pull request.
  assert.deepEqual(audit(4, [...history, made(4, [3])], merges).findings, [{ commit: sha(4), reason: 'no-pull-request' }]);
  // A pull request that names the commit but has no merge commit of its own does not count.
  assert.deepEqual(audit(4, [...history, made(4, [3])], [...merges, pull(13, null, 4)]).findings, [{ commit: sha(4), reason: 'no-pull-request' }]);
});

test('audit: the base was moved to the head of a pull request / pushed-head, and the commits before the head have no pull request', () => {
  const commits = [...history, pushed(4, [3]), pushed(5, [4])];
  assert.deepEqual(audit(5, commits, [...merges, pull(13, 5, 5)]).findings, [
    { commit: sha(5), reason: 'pushed-head', pr: 13 },
    { commit: sha(5), reason: 'not-made-by-github', pr: 13 },
    { commit: sha(4), reason: 'no-pull-request' },
  ]);
  // A head GitHub signed, such as one written through the contents API, is still a pushed head.
  assert.deepEqual(audit(4, [...history, made(4, [3])], [...merges, pull(13, 4, 4)]).findings, [{ commit: sha(4), reason: 'pushed-head', pr: 13 }]);
});

test('audit: a merge made elsewhere and pushed, which GitHub shows as merged / not-made-by-github', () => {
  const merged = [...merges, pull(13, 4, 40)];
  for (const commit of [
    pushed(4, [3, 40]),
    pushed(4, [3, 40], { verified: true }),
    pushed(4, [3, 40], { committerLogin: GITHUB_COMMITTER }),
    pushed(4, [3, 40], { committerLogin: null, verified: true }),
  ]) {
    assert.deepEqual(audit(4, [...history, commit], merged).findings, [{ commit: sha(4), reason: 'not-made-by-github', pr: 13 }]);
  }
});

test('audit: the walk never meets the start / every commit to the root is checked and start-not-in-history is reported', () => {
  const root = made(1, []);
  const result = audit(3, [...history, root], [...merges, pull(10, 1, 9)], 99);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.findings, [{ commit: sha(1), reason: 'start-not-in-history' }]);
  // The start is reachable only through a second parent: it is not on the first-parent history.
  const side = audit(3, [...history, root], [...merges, pull(10, 1, 9)], 30);
  assert.deepEqual(side.findings, [{ commit: sha(1), reason: 'start-not-in-history' }]);
});

test('audit: two pull requests merged by one commit / the lower number is named', () => {
  const result = audit(4, [...history, pushed(4, [3])], [...merges, pull(15, 4, 4), pull(14, 4, 4)]);
  assert.deepEqual(result.findings.map((f) => f.pr), [14, 14]);
});

test('audit: two pull requests merged by one commit, the head of the higher one / pushed-head names the one whose head it is', () => {
  const result = audit(4, [...history, pushed(4, [3])], [...merges, pull(14, 4, 40), pull(15, 4, 4)]);
  assert.deepEqual(result.findings, [
    { commit: sha(4), reason: 'pushed-head', pr: 15 },
    { commit: sha(4), reason: 'not-made-by-github', pr: 14 },
  ]);
});

test('audit: facts missing for a commit on the way, or a history that loops / throws, no partial answer', () => {
  assert.throws(() => audit(3, [made(3, [2, 30])], merges), /no facts for commit/);
  assert.throws(() => audit(3, [made(3, [2]), made(2, [3])], merges), /loops/);
});
