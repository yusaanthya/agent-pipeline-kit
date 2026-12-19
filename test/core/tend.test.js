import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tendLane, tendPulls, tendStep } from '../../src/core/tend.js';

const verdict = (v, reasons = []) => ({ verdict: v, lane: 'runner', headSha: 'c'.repeat(40), reasons, merge: null, codex: { state: 'clean', code: null }, limits: [] });
const reason = (v, code, detail) => (detail === undefined ? { verdict: v, code } : { verdict: v, code, detail });

test('tendStep: merge, fix:ci, fix:codex and update:base give a changing action', () => {
  assert.deepEqual(tendStep(verdict('merge')), { action: 'merge' });
  assert.deepEqual(tendStep(verdict('fix:ci', [reason('fix:ci', 'check-failed', 'check')])), { action: 'fix' });
  assert.deepEqual(tendStep(verdict('fix:codex', [reason('fix:codex', 'codex-blocking')])), { action: 'fix' });
  assert.deepEqual(tendStep(verdict('update:base', [reason('update:base', 'base-not-ancestor')])), { action: 'update' });
});

test('tendStep: a fix-round or review cap gives mark with the note the run writes', () => {
  assert.deepEqual(tendStep(verdict('hold:owner', [reason('hold:owner', 'fix-round-cap', '3 >= 3'), reason('fix:ci', 'check-failed', 'check')])), {
    action: 'mark', note: 'Fix-round cap reached; left for the owner.',
  });
  assert.deepEqual(tendStep(verdict('hold:owner', [reason('hold:owner', 'review-cap', '5 >= 5'), reason('fix:codex', 'codex-blocking')])), {
    action: 'mark', note: 'Review-request cap reached; left for the owner.',
  });
  assert.deepEqual(tendStep(verdict('hold:owner', [reason('hold:owner', 'review-cap', '5 >= 5'), reason('hold:owner', 'fix-round-cap', '3 >= 3')])), {
    action: 'mark', note: 'Fix-round cap reached; left for the owner. Review-request cap reached; left for the owner.',
  });
});

test('tendStep: every other hold, blocked and wait verdict is skipped', () => {
  const rows = [
    ['hold:owner', 'draft'], ['hold:owner', 'title-marker'], ['hold:owner', 'auto-merge-off'], ['hold:owner', 'not-in-allowlist'],
    ['hold:strong-review', 'strong-review-path'], ['blocked:manifest', 'manifest-json'], ['blocked:not-open', 'not-open'],
    ['blocked:not-mergeable', 'not-mergeable'], ['blocked:input', 'path-encoding'], ['wait:ci', 'check-running'], ['wait:codex', 'stale-review'],
    ['wait:halt', 'halt-issue-open'], ['wait:freeze', 'promotion-open'], ['wait:mergeable', 'mergeable-unknown'],
  ];
  for (const [v, code] of rows) assert.deepEqual(tendStep(verdict(v, [reason(v, code)])), { action: 'skip' }, `${v} ${code}`);
});

test('tendStep: a needed batch test gives batch; waiting for a batch is a skip that says what it waits for', () => {
  assert.deepEqual(tendStep(verdict('test:batch', [reason('test:batch', 'batch-needed')])), { action: 'batch' });
  assert.deepEqual(tendStep(verdict('test:batch', [reason('test:batch', 'batch-failed', 'c1')])), { action: 'batch' });
  assert.deepEqual(tendStep(verdict('wait:batch', [reason('wait:batch', 'batch-pending', 'c1')])), { action: 'skip', batch: 'pending' });
  assert.deepEqual(tendStep(verdict('wait:batch', [reason('wait:batch', 'batch-order', 'c1')])), { action: 'skip', batch: 'order' });
  // A pull request that failed alone in a batch is fixed like any failed check, and a cap still marks it.
  assert.deepEqual(tendStep(verdict('fix:ci', [reason('fix:ci', 'batch-check-failed', 'check on c1')])), { action: 'fix' });
  assert.equal(tendStep(verdict('hold:owner', [reason('hold:owner', 'fix-round-cap', '3 >= 3'), reason('fix:ci', 'batch-check-failed', 'check on c1')])).action, 'mark');
  // Another wait or a hold that outranks the batch reason is an ordinary skip.
  assert.deepEqual(tendStep(verdict('wait:mergeable', [reason('wait:mergeable', 'mergeable-unknown'), reason('wait:batch', 'batch-order', 'c1')])), { action: 'skip' });
  assert.deepEqual(tendStep(verdict('blocked:batch', [reason('blocked:batch', 'batch-tree-mismatch', 'c1')])), { action: 'skip' });
});

// One evaluated pull request of the lane, by the verdict that wins.
const head = (n) => n.toString(16).padStart(40, '6');
const entry = (pr, v, code) => {
  const result = { ...verdict(v, v === 'merge' ? [] : [reason(v, code)]), headSha: head(pr) };
  return { pr, headSha: head(pr), verdict: result, step: tendStep(result) };
};
const merge = (pr) => entry(pr, 'merge');
const fix = (pr) => entry(pr, 'fix:ci', 'check-failed');
const update = (pr) => entry(pr, 'update:base', 'base-not-ancestor');
const held = (pr) => entry(pr, 'hold:owner', 'draft');
const needs = (pr) => entry(pr, 'test:batch', 'batch-needed');
const pending = (pr) => entry(pr, 'wait:batch', 'batch-pending');
const order = (pr) => entry(pr, 'wait:batch', 'batch-order');
const brief = (e) => ({ pr: e.pr, verdict: e.verdict.verdict, reasons: e.verdict.reasons });

test('tendLane: without batches, the oldest pull request that asks for an action is acted on, as soon as it is seen', () => {
  const [a, b, c] = [held(1), fix(2), merge(3)];
  assert.equal(tendLane([a], false), null);
  assert.deepEqual(tendLane([a, b], false), { kind: 'act', entry: b, skipped: [brief(a)] });
  assert.deepEqual(tendLane([a, b, c], true), { kind: 'act', entry: b, skipped: [brief(a)] });
  assert.deepEqual(tendLane([a, update(2)], true).entry.step, { action: 'update' });
  assert.deepEqual(tendLane([a, held(2)], true), { kind: 'none', skipped: [brief(a), brief(held(2))] });
  assert.deepEqual(tendLane([], true), { kind: 'none', skipped: [] });
  assert.equal(tendLane([], false), null);
});

test('tendLane: pull requests need a batch test and none is being checked / batch, with every one that wants it, oldest first', () => {
  const [a, b, c, d] = [needs(1), held(2), needs(3), fix(4)];
  assert.equal(tendLane([a, b, c, d], false), null);
  assert.deepEqual(tendLane([a, b, c, d], true), {
    kind: 'batch', pulls: [{ pr: 1, headSha: head(1) }, { pr: 3, headSha: head(3) }], skipped: [brief(b), brief(d)],
  });
});

test('tendLane: a merge is taken wherever it is, before a batch test', () => {
  const [a, b, c] = [needs(1), order(2), merge(3)];
  assert.deepEqual(tendLane([a, b, c], false), { kind: 'act', entry: c, skipped: [brief(a), brief(b)] });
});

test('tendLane: an older fix comes before a batch test; a younger fix waits for it unless a batch is being checked', () => {
  assert.deepEqual(tendLane([fix(1), needs(2)], false).entry.pr, 1);
  assert.equal(tendLane([needs(1), fix(2)], true).kind, 'batch');
  const [a, b, c] = [needs(1), pending(2), fix(3)];
  assert.deepEqual(tendLane([a, b, c], true), { kind: 'act', entry: c, skipped: [brief(a), brief(b)] });
});

test('tendLane: a batch is being checked / pull requests that need a test wait for it', () => {
  const [a, b, c] = [pending(1), pending(2), needs(3)];
  assert.deepEqual(tendLane([a, b, c], true), { kind: 'none', skipped: [brief(a), brief(b), brief(c)] });
});

test('tendLane: pull requests wait their turn in a batch whose next one does not merge / they get a new batch test', () => {
  // The pull request before them in the batch is held, so nothing in the lane merges.
  const [a, b, c] = [held(1), order(2), order(3)];
  assert.deepEqual(tendLane([a, b, c], true), {
    kind: 'batch', pulls: [{ pr: 2, headSha: head(2) }, { pr: 3, headSha: head(3) }], skipped: [brief(a)],
  });
  // With the next one ready to merge, the merge is taken and they keep waiting.
  assert.equal(tendLane([merge(1), order(2), order(3)], true).entry.pr, 1);
  assert.equal(tendLane([order(2), order(3), merge(4)], true).entry.pr, 4);
});

test('tendStep: a collect-failed reason is an error, never a skip', () => {
  assert.deepEqual(tendStep(verdict('blocked:input', [reason('blocked:input', 'collect-failed', 'gh api failed')])), {
    error: 'collect-failed', detail: 'gh api failed',
  });
});

const manifest = (lane = {}) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'preview', auto_merge: true, tier: { default: 'auto', strong_review: [] }, max_changed_lines: null, marker: 'Auto-Merged-By: r', ...lane } },
});
const pull = (number, headRef, extra = {}) => ({ number, state: 'open', headRef, headRepo: 'owner/repo', baseRef: 'preview', createdAt: '2026-11-10T10:00:00Z', ...extra });

test('tendPulls: queue heads of this repository into the lane base, oldest first, then by number', () => {
  const pulls = [
    pull(5, 'claude/item-e', { createdAt: '2026-11-10T12:00:00+01:00' }),
    pull(4, 'claude/item-d', { createdAt: '2026-11-10T10:30:00Z' }),
    pull(3, 'claude/item-c', { createdAt: '2026-11-10T11:00:00Z' }),
    pull(2, 'claude/item-b', { createdAt: '2026-11-10T11:00:00Z' }),
    pull(9, 'preview', { baseRef: 'main' }),
    pull(8, 'feature/x'),
    pull(7, 'claude/item-f', { headRepo: 'someone/repo' }),
    pull(6, 'claude/item-g', { baseRef: 'main' }),
    pull(1, 'claude/item-a', { headRepo: 'Owner/Repo', createdAt: '2026-11-10T09:00:00Z' }),
  ];
  assert.deepEqual(tendPulls(manifest(), 'owner/repo', pulls), { ok: true, lane: 'runner', pulls: [1, 4, 2, 3, 5] });
});

test('tendPulls: a missing or invalid manifest, or one without a queue lane, is an error', () => {
  assert.equal(tendPulls(null, 'owner/repo', []).error, 'manifest-missing');
  assert.equal(tendPulls('{', 'owner/repo', []).error, 'manifest-json');
  const caller = JSON.parse(manifest());
  caller.lanes.runner.kind = 'caller';
  assert.equal(tendPulls(JSON.stringify(caller), 'owner/repo', []).error, 'no-queue-lane');
});
