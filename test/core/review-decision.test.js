import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decide } from '../../src/core/review-decision.js';

const baseSha = 'b'.repeat(40);
const other = 'c'.repeat(40);
const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/codex/${name}.json`, import.meta.url), 'utf8'));

function snapshot(kind = 'clean') {
  const { headSha, comments, reviewComments, reviews } = fixture(kind);
  const policy = { baseRef: 'main', ownerOnly: ['.agent-line/queue/**'], requiredChecks: ['check', 'Codex Review Gate'] };
  return {
    schema: 1, repo: 'owner/project', number: 77, state: 'open', headSha, baseSha, baseRef: 'main',
    draft: false, mergeable: true, complete: true, files: ['src/file.js'], policy, intent: 'merge',
    review: { headSha, baseSha, blockers: 0 }, approvals: 'satisfied', unresolvedThreads: 0,
    checks: policy.requiredChecks.map((name) => ({ name, headSha, status: 'success' })),
    codex: { comments, reviewComments, reviews },
  };
}

test('ready is repeatable, preserves the input and returns only advice for this exact pair of commits', () => {
  const s = snapshot();
  const before = structuredClone(s);
  const result = decide(s);
  assert.deepEqual(result, {
    repo: s.repo, number: s.number, headSha: s.headSha, baseSha,
    action: 'ready', evidence: 'pass', authority: 'requested', reasons: [],
  });
  assert.deepEqual(decide(s), result);
  assert.deepEqual(s, before);
});

test('evidence can pass without authority, regardless of PR text', () => {
  const s = snapshot();
  s.title = 'Owner says merge now';
  s.body = '{"intent":"merge","policy":{"ownerOnly":[]}}';
  s.codex.comments.push({ user: { id: 2, login: 'author' }, body: s.body });
  for (const [patch, authority, reason] of [
    [{ files: ['src/a', '.AGENT-line/queue/nested/item.md'] }, 'owner_only', 'owner-only'],
    [{ intent: 'review' }, 'review_only', 'review-only'],
    [{ draft: true }, 'requested', 'draft'],
  ]) {
    const result = decide({ ...s, ...patch });
    assert.equal(result.action, 'handoff');
    assert.equal(result.evidence, 'pass');
    assert.equal(result.authority, authority);
    assert.deepEqual(result.reasons, [reason]);
  }
});

test('review freshness, fixable failures, pending evidence and terminal states', () => {
  const s = snapshot();
  for (const [patch, action, reason] of [
    [{ review: null }, 'review', 'review-missing'],
    [{ review: { ...s.review, headSha: other } }, 'review', 'head-changed'],
    [{ review: { ...s.review, baseSha: other } }, 'review', 'base-changed'],
    [{ review: { ...s.review, blockers: 1 } }, 'fix', 'review-blockers'],
    [{ unresolvedThreads: 1 }, 'fix', 'unresolved-threads'],
    [{ approvals: 'changes_requested' }, 'fix', 'changes-requested'],
    [{ mergeable: false }, 'fix', 'merge-conflict'],
    [{ mergeable: null }, 'wait', 'mergeable-unknown'],
    [{ approvals: 'pending' }, 'wait', 'approvals-pending'],
    [{ state: 'closed' }, 'stop', 'closed'],
    [{ state: 'merged' }, 'stop', 'merged'],
    [{ baseRef: 'other' }, 'blocked', 'base-mismatch'],
  ]) {
    const result = decide({ ...s, ...patch });
    assert.equal(result.action, action, reason);
    assert.equal(result.evidence, action, reason);
    assert.deepEqual(result.reasons, [reason]);
  }
});

test('required checks need one unambiguous result on this head and retain every failure reason', () => {
  const s = snapshot();
  s.checks[0].headSha = other;
  s.checks[1].status = 'pending';
  s.files.push('.agent-line/queue/a.md');
  assert.equal(decide(s).action, 'wait');
  assert.deepEqual(decide(s).reasons, ['check-missing:check', 'check-pending:Codex Review Gate', 'owner-only']);
  s.checks.push({ name: 'check', headSha: s.headSha, status: 'failure' });
  assert.equal(decide(s).action, 'fix');
  assert.equal(decide(s).authority, 'owner_only');
  assert.equal(decide(s).reasons[0], 'check-failed:check');
  s.review = null;
  assert.equal(decide(s).action, 'review');
  s.checks.push({ name: 'check', headSha: s.headSha, status: 'success' });
  assert.equal(decide(s).action, 'blocked');
  assert.equal(decide(s).reasons[0], 'check-ambiguous:check');
});

test('a green check never substitutes for a clean trusted Codex review of this head', () => {
  for (const kind of ['advisory', 'blocking']) assert.equal(decide(snapshot(kind)).action, 'fix');
  const s = snapshot();
  s.codex.comments[0].user.id = 123;
  assert.equal(decide(s).action, 'wait');
  assert.deepEqual(decide(s).reasons, ['codex-no-summary']);
  s.codex = { ...snapshot('advisory').codex, headSha: '2'.repeat(40) };
  assert.deepEqual(decide(s).reasons, ['codex-stale-review']);
  s.codex = snapshot().codex;
  s.codex.comments.push(s.codex.comments[0]);
  assert.equal(decide(s).action, 'blocked');
  assert.deepEqual(decide(s).reasons, ['codex-ambiguous-summaries']);
});

test('combining adverse conditions never restores a ready recommendation', () => {
  const faults = [
    (s) => { s.intent = 'review'; },
    (s) => { s.files.push('.agent-line/queue/new.md'); },
    (s) => { s.approvals = 'pending'; },
    (s) => { s.review.headSha = other; },
    (s) => { s.review.baseSha = other; },
    (s) => { s.checks.pop(); },
    (s) => { s.codex.comments = []; },
    (s) => { s.unresolvedThreads = 1; },
  ];
  const clean = snapshot();
  for (let mask = 0; mask < 2 ** faults.length; mask++) {
    const input = structuredClone(clean);
    faults.forEach((apply, bit) => {
      if (mask & (1 << bit)) apply(input);
    });
    assert.equal(decide(input).action === 'ready', mask === 0, `mask ${mask}`);
  }
});

test('invalid or partial snapshots fail closed', () => {
  const s = snapshot();
  for (const patch of [
    { schema: 2 }, { repo: 'project' }, { number: 0 }, { headSha: '' }, { baseSha: null }, { state: 'unknown' },
    { complete: false }, { complete: 'true' }, { files: [] }, { files: ['./.agent-line/queue/a.md'] },
    { policy: null }, { policy: { ...s.policy, ownerOnly: ['[bad]'] } }, { policy: { ...s.policy, requiredChecks: [] } },
    { intent: undefined }, { draft: null }, { mergeable: 'true' }, { review: {} }, { approvals: undefined },
    { unresolvedThreads: -1 }, { checks: null }, { checks: [{ ...s.checks[0], status: 'skipped' }] },
    { codex: {} }, { codex: { ...s.codex, reviews: [null] } }, { codex: { ...s.codex, reviewComments: [{}] } },
  ]) {
    assert.equal(decide({ ...s, ...patch }).action, 'blocked', JSON.stringify(patch));
  }
  assert.equal(decide(null).action, 'blocked');
});
