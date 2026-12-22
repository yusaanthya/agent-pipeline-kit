import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, readEvidence } from '../../src/core/verdict.js';
import { baseline, checkRun, codexSummary, deepFreeze, editManifest, SHA } from '../support/baseline.js';

const PASS = { pass: true, reasons: [] };
const read = (edit) => {
  const input = baseline();
  edit?.(input);
  return readEvidence(deepFreeze(input));
};
const p1 = { user: codexSummary().user, body: '[P1] Fix', commit_id: SHA, original_commit_id: SHA };

test('evidence: everything good / pass without reasons', () => {
  assert.deepEqual(read(), PASS);
});

for (const [name, edit, reason] of [
  ['closed pull request', (i) => { i.pr.state = 'closed'; }, { verdict: 'blocked:not-open', code: 'not-open' }],
  ['no check run', (i) => { i.checkRuns = []; }, { verdict: 'wait:ci', code: 'check-missing', detail: 'check' }],
  ['running check', (i) => { i.checkRuns = [checkRun({ status: 'in_progress' })]; }, { verdict: 'wait:ci', code: 'check-running', detail: 'check' }],
  ['failed check', (i) => { i.checkRuns = [checkRun({ conclusion: 'failure' })]; }, { verdict: 'fix:ci', code: 'check-failed', detail: 'check' }],
  ['cancelled check', (i) => { i.checkRuns = [checkRun({ conclusion: 'cancelled' })]; }, { verdict: 'blocked:check', code: 'check-conclusion', detail: 'check=cancelled' }],
  ['check of another app', (i) => { i.checkRuns = [checkRun({ app: { slug: 'other' } })]; }, { verdict: 'wait:ci', code: 'check-missing', detail: 'check' }],
  ['review of another head', (i) => { i.codex.comments = [codexSummary({ commit_sha: 'e'.repeat(40) })]; }, { verdict: 'wait:codex', code: 'stale-review' }],
  ['P1 finding', (i) => { i.codex.reviewComments = [p1]; }, { verdict: 'fix:codex', code: 'p0-p1' }],
  ['unknown mergeability', (i) => { i.pr.mergeable = null; }, { verdict: 'wait:mergeable', code: 'mergeable-unknown' }],
  ['conflict', (i) => { i.pr.mergeable = false; }, { verdict: 'blocked:not-mergeable', code: 'not-mergeable' }],
  ['conflict on a stale base', (i) => { i.pr.mergeable = false; i.baseIsAncestor = false; }, { verdict: 'blocked:not-mergeable', code: 'not-mergeable' }],
]) {
  test(`evidence: ${name} / no pass, and the condition is named`, () => {
    assert.deepEqual(read(edit), { pass: false, reasons: [reason] });
  });
}

test('evidence: several failed conditions / each is listed, in the order of a verdict', () => {
  const result = read((i) => {
    i.checkRuns = [checkRun({ conclusion: 'failure' })];
    i.codex.comments = [];
    i.pr.mergeable = null;
    i.pr.state = 'closed';
  });
  assert.equal(result.pass, false);
  assert.deepEqual(result.reasons.map((r) => r.code), ['not-open', 'no-summary', 'mergeable-unknown', 'check-failed']);
});

test('evidence: a manifest that is missing or invalid / the required checks are unknown / no pass', () => {
  for (const [text, code] of [[null, 'manifest-missing'], ['{', 'manifest-json'], ['{}', 'manifest-invalid']]) {
    const result = read((i) => { i.manifestText = text; });
    assert.equal(result.pass, false);
    assert.deepEqual(result.reasons.map((r) => [r.verdict, r.code]), [['blocked:manifest', code]]);
  }
});

// What decides who may merge, or when, is in the verdict only.
for (const [name, edit, verdict] of [
  ['no lane', (i) => { i.pr.headRef = 'preview'; }, 'hold:owner'],
  ['stale base', (i) => { i.baseIsAncestor = false; }, 'update:base'],
  ['draft', (i) => { i.pr.draft = true; }, 'hold:owner'],
  ['halt', (i) => { i.haltIssues = [{ number: 3, createdAt: '2026-11-10T00:00:00Z', closedAt: null }]; }, 'wait:halt'],
  ['owner-only path', (i) => { i.files[0].path = '.github/workflows/ci.yml'; }, 'hold:owner'],
  ['auto merge off', (i) => { editManifest(i, (m) => { m.lanes.runner.auto_merge = false; }); }, 'hold:owner'],
]) {
  test(`evidence: ${name} / the verdict is ${verdict} / the evidence still passes`, () => {
    const input = baseline();
    edit(input);
    assert.equal(evaluate(input).verdict, verdict);
    assert.deepEqual(readEvidence(input), PASS);
  });
}

test('evidence: a replay input / the state and mergeability at that time are unknown / refused', () => {
  assert.throws(() => read((i) => { i.asOf = '2026-11-10T12:00:00Z'; }), /live only/);
});
