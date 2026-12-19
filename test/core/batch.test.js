import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchBranch, batchChecks, batchEvidence, batchTrailer, failedBatches, landedReason, planBatch, trailerOf } from '../../src/core/batch.js';
import { BATCH_BRANCH, QUEUE_BRANCH } from '../../src/core/constants.js';
import { checkRun } from '../support/baseline.js';

const sha = (c) => c.repeat(40);
const [H1, H2, H3] = [sha('1'), sha('2'), sha('3')];
const [T0, T1, T2, T3, OTHER] = ['t0', 't1', 't2', 't3', 'tx'];
const ok = [checkRun()];
const failed = [checkRun({ conclusion: 'failure' })];
const running = [checkRun({ status: 'in_progress', conclusion: null })];
const cancelled = [checkRun({ conclusion: 'cancelled' })];
const batch = (commit, heads, checkRuns, extra = {}) => ({
  commit, valid: true, baseSha: sha('b'), baseTree: T0, heads, trees: [T1, T2, T3].slice(0, heads.length), checkRuns, ...extra,
});
const facts = (batches, extra = {}) => ({ baseTree: T0, trailer: { state: 'none' }, mergedTree: null, batches, ...extra });
const evidence = (batchFacts, headSha, extra = {}) => batchEvidence({ batch: batchFacts, headSha, checks: ['check'], tMs: null, replay: false, ...extra });
const needed = { reason: { verdict: 'test:batch', code: 'batch-needed' }, commit: null };

test('batch names: a branch carries the base tip and a number, and is never a queue branch', () => {
  const name = batchBranch(sha('b'), 3);
  assert.equal(name, `claude/batch-${sha('b')}-3`);
  assert.deepEqual(BATCH_BRANCH.exec(name).slice(1), [sha('b'), '3']);
  assert.equal(QUEUE_BRANCH.test(name), false);
  for (const bad of [`claude/batch-${sha('b')}-0`, `claude/batch-${sha('b')}-1x`, `claude/batch-${'b'.repeat(39)}-1`, `x/claude/batch-${sha('b')}-1`]) {
    assert.equal(BATCH_BRANCH.test(bad), false, bad);
  }
});

test('trailerOf: exactly one Batch-Tested line names the batch; none, a malformed one, or two do not', () => {
  assert.deepEqual(trailerOf(`feat: x (#3)\n\nAuto-Merged-By: r\n${batchTrailer(H1)}\n`), { state: 'one', sha: H1 });
  assert.deepEqual(trailerOf(`feat: x\r\n\r\n${batchTrailer(H1)}\r\n`), { state: 'one', sha: H1 });
  assert.deepEqual(trailerOf('feat: x\n\nAuto-Merged-By: r\n'), { state: 'none' });
  assert.deepEqual(trailerOf(null), { state: 'none' });
  assert.deepEqual(trailerOf(`feat: x\n\n Batch-Tested: ${H1}`), { state: 'none' });
  assert.deepEqual(trailerOf(`feat: x\n\nBatch-Tested: ${H1.slice(1)}`), { state: 'none' });
  assert.deepEqual(trailerOf(`${batchTrailer(H1)}\n${batchTrailer(H2)}`), { state: 'many' });
});

test('batchChecks: every required check must pass; a failure wins over an unfinished check; other apps do not count', () => {
  const two = (a, b) => [checkRun({ name: 'a', ...a }), checkRun({ name: 'b', id: 101, ...b })];
  assert.deepEqual(batchChecks(two({}, {}), ['a', 'b'], null), { state: 'success' });
  assert.deepEqual(batchChecks(two({}, {}), ['a', 'b', 'c'], null), { state: 'pending' });
  assert.deepEqual(batchChecks(two({}, { status: 'queued', conclusion: null }), ['a', 'b'], null), { state: 'pending' });
  assert.deepEqual(batchChecks(two({ status: 'queued', conclusion: null }, { conclusion: 'failure' }), ['a', 'b'], null), { state: 'failure', name: 'b' });
  assert.deepEqual(batchChecks(two({}, { conclusion: 'cancelled' }), ['a', 'b'], null), { state: 'other', name: 'b' });
  assert.deepEqual(batchChecks([checkRun({ app: { slug: 'someone' } })], ['check'], null), { state: 'pending' });
  assert.deepEqual(batchChecks([], 'none', null), { state: 'success' });
  // Replay: a run that finished after the merge time had not passed yet.
  assert.deepEqual(batchChecks(ok, ['check'], Date.parse('2026-11-10T09:03:00Z')), { state: 'pending' });
  assert.deepEqual(batchChecks(ok, ['check'], Date.parse('2026-11-10T09:06:00Z')), { state: 'success' });
});

test('batchEvidence: no facts, no batch with the head, or an invalid batch / a batch test is needed', () => {
  assert.deepEqual(evidence(null, H1), needed);
  assert.deepEqual(evidence(undefined, H1), needed);
  assert.deepEqual(evidence(facts([]), H1), needed);
  assert.deepEqual(evidence(facts([batch('c1', [H2], ok)]), H1), needed);
  assert.deepEqual(evidence(facts([{ commit: 'c1', valid: false, why: 'tree-differs' }]), H1), needed);
});

test('batchEvidence: the base holds what the batch held before the head and the checks passed / the batch is the evidence', () => {
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], ok)]), H1), { reason: null, commit: 'c1', change: null });
  // After the first head landed, the base holds the tree after it: the second is next.
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], ok)], { baseTree: T1 }), H2), { reason: null, commit: 'c1', change: null });
});

test('batchEvidence: the batch that is the evidence says what the head step changed / that change is handed on', () => {
  const change = { files: [{ path: 'a.md' }] };
  const passed = batch('c1', [H1], ok, { change });
  assert.deepEqual(evidence(facts([batch('c2', [H1, H2], running, { change: { files: [] } }), passed]), H1), { reason: null, commit: 'c1', change });
});

test('batchEvidence: the head is in a passed batch but others come first / it waits its turn', () => {
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2, H3], ok)]), H3).reason, { verdict: 'wait:batch', code: 'batch-order', detail: 'c1' });
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2, H3], ok)], { baseTree: T1 }), H3).reason.code, 'batch-order');
});

test('batchEvidence: the base holds something the batch never held, or already holds the head / that batch proves nothing', () => {
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], ok)], { baseTree: OTHER }), H1), needed);
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], ok)], { baseTree: OTHER }), H2), needed);
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], ok)], { baseTree: T1 }), H1), needed);
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], ok)], { baseTree: T2 }), H2), needed);
});

test('batchEvidence: checks not finished / wait; failed with others / a smaller batch; failed alone / fix; another conclusion / blocked', () => {
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], running)]), H1).reason, { verdict: 'wait:batch', code: 'batch-pending', detail: 'c1' });
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], [])]), H2).reason, { verdict: 'wait:batch', code: 'batch-pending', detail: 'c1' });
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], failed)]), H1).reason, { verdict: 'test:batch', code: 'batch-failed', detail: 'c1' });
  assert.deepEqual(evidence(facts([batch('c1', [H1, H2], failed)]), H2).reason, { verdict: 'test:batch', code: 'batch-failed', detail: 'c1' });
  assert.deepEqual(evidence(facts([batch('c1', [H1], failed)]), H1).reason, { verdict: 'fix:ci', code: 'batch-check-failed', detail: 'check on c1' });
  assert.deepEqual(evidence(facts([batch('c1', [H1], cancelled)]), H1).reason, { verdict: 'blocked:batch', code: 'batch-check-conclusion', detail: 'check on c1' });
  assert.equal(evidence(facts([batch('c1', [H1, H2], cancelled)]), H2).reason.verdict, 'blocked:batch');
});

test('batchEvidence: several batches hold the head / the strongest one decides, in any order', () => {
  const passed = batch('c-ok', [H1], ok);
  const pending = batch('c-run', [H1, H2], running);
  const alone = batch('c-alone', [H1], failed);
  const group = batch('c-group', [H1, H2], failed);
  for (const list of [[group, alone, pending, passed], [passed, pending, alone, group]]) {
    assert.deepEqual(evidence(facts(list), H1), { reason: null, commit: 'c-ok', change: null });
  }
  for (const list of [[group, alone, pending], [pending, alone, group]]) assert.equal(evidence(facts(list), H1).reason.code, 'batch-pending');
  for (const list of [[group, alone], [alone, group]]) assert.equal(evidence(facts(list), H1).reason.code, 'batch-check-failed');
  // Neither passed nor failed stops the head, whatever a failed batch or a turn in a passed one says:
  // either of those would ask for another batch, which could end the same way on every run.
  const stopped = batch('c-stop', [H1, H2], cancelled);
  for (const list of [[stopped, group], [group, stopped]]) assert.equal(evidence(facts(list), H1).reason.code, 'batch-check-conclusion');
  const waiting = batch('c-wait', [H3, H2], ok);
  for (const list of [[stopped, waiting], [waiting, stopped]]) {
    assert.deepEqual(evidence(facts(list), H2).reason, { verdict: 'blocked:batch', code: 'batch-check-conclusion', detail: 'check on c-stop' });
  }
  // A passed or unfinished batch, or a failure alone, still says more.
  assert.deepEqual(evidence(facts([stopped, passed]), H1), { reason: null, commit: 'c-ok', change: null });
  assert.equal(evidence(facts([stopped, pending]), H1).reason.code, 'batch-pending');
  assert.equal(evidence(facts([stopped, alone]), H1).reason.code, 'batch-check-failed');
  // A new head after a fix is in no failed batch.
  assert.deepEqual(evidence(facts([group, alone]), H3), needed);
});

test('batchEvidence: second in a passed batch whose first does not merge, then failed alone on the same base / fix, not an endless wait', () => {
  const passed = batch('c-first', [H1, H2], ok);
  const alone = batch('c-alone', [H2], failed);
  for (const list of [[passed, alone], [alone, passed]]) {
    assert.deepEqual(evidence(facts(list), H2).reason, { verdict: 'fix:ci', code: 'batch-check-failed', detail: 'check on c-alone' });
  }
  // Once the first has merged, the base is no longer the base the lone batch failed on, and the passed batch counts.
  assert.deepEqual(evidence(facts([passed, alone], { baseTree: T1 }), H2), { reason: null, commit: 'c-first', change: null });
  // A lone batch that is still being checked is waited for.
  assert.equal(evidence(facts([passed, batch('c-alone', [H2], running)]), H2).reason.code, 'batch-pending');
});

test('batchEvidence replay: only the batch the merge commit names counts, and the merge must hold the tree after the head', () => {
  const one = batch('c1', [H1, H2], ok);
  const replay = (extra, head = H1) => evidence(facts([one], extra), head, { replay: true, tMs: Date.parse('2026-11-10T12:00:00Z') });
  assert.deepEqual(replay({ trailer: { state: 'one', sha: 'c1' }, mergedTree: T1 }), { reason: null, commit: 'c1', change: null });
  assert.deepEqual(replay({ trailer: { state: 'one', sha: 'c1' }, baseTree: T1, mergedTree: T2 }, H2), { reason: null, commit: 'c1', change: null });
  assert.deepEqual(replay({ trailer: { state: 'one', sha: 'c1' }, mergedTree: OTHER }).reason, { verdict: 'blocked:batch', code: 'batch-tree-mismatch', detail: 'c1' });
  assert.deepEqual(replay({ trailer: { state: 'none' }, mergedTree: T1 }), needed);
  assert.deepEqual(replay({ trailer: { state: 'many' }, mergedTree: T1 }), needed);
  assert.deepEqual(replay({ trailer: { state: 'one', sha: 'another' }, mergedTree: T1 }), needed);
  // The check passed only after the merge time.
  const early = evidence(facts([one], { trailer: { state: 'one', sha: 'c1' }, mergedTree: T1 }), H1, { replay: true, tMs: Date.parse('2026-11-10T09:01:00Z') });
  assert.equal(early.reason.code, 'batch-pending');
});

test('landedReason: the base tip names a batch / the base must hold a tree of that batch, else the lane is blocked', () => {
  const one = batch('c1', [H1, H2], ok);
  assert.equal(landedReason(null), null);
  assert.equal(landedReason(facts([one])), null);
  assert.equal(landedReason(facts([one], { trailer: { state: 'one', sha: 'c1' }, baseTree: T1 })), null);
  assert.equal(landedReason(facts([one], { trailer: { state: 'one', sha: 'c1' }, baseTree: T2 })), null);
  assert.deepEqual(landedReason(facts([one], { trailer: { state: 'one', sha: 'c1' }, baseTree: OTHER })), { verdict: 'blocked:batch', code: 'batch-tree-mismatch', detail: 'c1' });
  // The batch base itself is not a tree a landing leaves.
  assert.equal(landedReason(facts([one], { trailer: { state: 'one', sha: 'c1' }, baseTree: T0 })).code, 'batch-tree-mismatch');
  assert.deepEqual(landedReason(facts([one], { trailer: { state: 'many' } })), { verdict: 'blocked:batch', code: 'batch-trailer-ambiguous' });
  // A named commit that is not a batch proves nothing either way.
  assert.equal(landedReason(facts([{ commit: 'c1', valid: false, why: 'no-base-line' }], { trailer: { state: 'one', sha: 'c1' }, baseTree: OTHER })), null);
  assert.equal(landedReason(facts([], { trailer: { state: 'one', sha: 'c1' }, baseTree: OTHER })), null);
});

test('failedBatches: the head sets of failed batches built on the base tip only', () => {
  const list = [
    batch('c1', [H1, H2], failed), batch('c2', [H1], ok), batch('c3', [H3], running),
    batch('c4', [H2, H3], failed, { baseTree: OTHER }), { commit: 'c5', valid: false, why: 'tree-differs' },
  ];
  assert.deepEqual(failedBatches(facts(list), ['check']), [[H1, H2]]);
  assert.deepEqual(failedBatches(null, ['check']), []);
});

const pull = (pr, headSha) => ({ pr, headSha });
const [P1, P2, P3, P4, P5] = [pull(1, sha('1')), pull(2, sha('2')), pull(3, sha('3')), pull(4, sha('4')), pull(5, sha('5'))];
const heads = (...ps) => ps.map((p) => p.headSha);

test('planBatch: the oldest pull requests, at most max_batch', () => {
  assert.deepEqual(planBatch([P1, P2, P3], [], 4), [P1, P2, P3]);
  assert.deepEqual(planBatch([P1, P2, P3, P4, P5], [], 4), [P1, P2, P3, P4]);
  assert.deepEqual(planBatch([P1, P2], [], 1), [P1]);
  assert.deepEqual(planBatch([], [], 4), []);
});

test('planBatch: a set that contains a whole failed batch is halved until it does not', () => {
  assert.deepEqual(planBatch([P1, P2, P3, P4], [heads(P1, P2, P3, P4)], 4), [P1, P2]);
  assert.deepEqual(planBatch([P1, P2, P3, P4], [heads(P1, P2, P3, P4), heads(P1, P2)], 4), [P1]);
  assert.deepEqual(planBatch([P1, P2, P3], [heads(P1, P2, P3)], 4), [P1, P2]);
  // A failed batch further along does not stop the oldest ones.
  assert.deepEqual(planBatch([P1, P2, P3, P4], [heads(P3, P4)], 4), [P1, P2]);
  // A failed batch with a head that is no longer eligible says nothing about the rest.
  assert.deepEqual(planBatch([P2, P3], [heads(P1, P2)], 4), [P2, P3]);
});

test('planBatch: a pull request that failed alone is left out and the next ones are planned', () => {
  assert.deepEqual(planBatch([P1, P2, P3], [heads(P1)], 4), [P2, P3]);
  assert.deepEqual(planBatch([P1], [heads(P1)], 4), []);
  assert.deepEqual(planBatch([P1, P2], [heads(P1), heads(P2)], 4), []);
});
