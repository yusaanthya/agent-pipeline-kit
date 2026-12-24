import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tendPulls, tendStep } from '../../src/core/tend.js';

const verdict = (v, reasons = []) => ({ verdict: v, lane: 'runner', headSha: 'c'.repeat(40), reasons, merge: null, codex: { state: 'clean', code: null }, limits: [] });
const reason = (v, code, detail) => (detail === undefined ? { verdict: v, code } : { verdict: v, code, detail });

test('tendStep: merge, fix:ci, fix:codex and update:base give a changing action', () => {
  assert.deepEqual(tendStep(verdict('merge')), { action: 'merge' });
  assert.deepEqual(tendStep(verdict('fix:ci', [reason('fix:ci', 'check-failed', 'check')])), { action: 'fix' });
  assert.deepEqual(tendStep(verdict('fix:codex', [reason('fix:codex', 'codex-blocking')])), { action: 'fix' });
  assert.deepEqual(tendStep(verdict('update:base', [reason('update:base', 'base-not-ancestor')])), { action: 'update' });
});

test('tendStep: a fix-round cap gives mark with the note the run writes', () => {
  assert.deepEqual(tendStep(verdict('hold:owner', [reason('hold:owner', 'fix-round-cap', '3 >= 3'), reason('fix:ci', 'check-failed', 'check')])), {
    action: 'mark', note: 'Fix-round cap reached; left for the owner.',
  });
});

test('tendStep: every other hold, blocked and wait verdict is skipped', () => {
  const rows = [
    ['hold:owner', 'draft'], ['hold:owner', 'title-marker'], ['hold:owner', 'auto-merge-off'], ['hold:owner', 'not-in-allowlist'],
    ['blocked:manifest', 'manifest-json'], ['blocked:not-open', 'not-open'],
    ['blocked:not-mergeable', 'not-mergeable'], ['blocked:input', 'path-encoding'], ['wait:ci', 'check-running'], ['wait:codex', 'stale-review'],
    ['wait:halt', 'halt-issue-open'], ['wait:freeze', 'promotion-open'], ['wait:mergeable', 'mergeable-unknown'],
  ];
  for (const [v, code] of rows) assert.deepEqual(tendStep(verdict(v, [reason(v, code)])), { action: 'skip' }, `${v} ${code}`);
});

const HEAD = 'c'.repeat(40);
const noResult = reason('blocked:codex', 'findings-null');
const NOTE = `Codex review requested again for ${HEAD}: the completed review gave no result.`;

test('tendStep: a completed review without a result gives review with the note, also when the owner merges or the head needs more work', () => {
  for (const others of [[], [reason('hold:owner', 'queue-merge-owner')], [reason('fix:ci', 'check-failed', 'check')], [reason('update:base', 'base-not-ancestor')]]) {
    assert.deepEqual(tendStep(verdict('blocked:codex', [noResult, ...others]), 'Summary'), { action: 'review', note: NOTE });
  }
  assert.deepEqual(tendStep(verdict('blocked:codex', [noResult]), null), { action: 'review', note: NOTE });
});

test('tendStep: the body has the note for this head / skipped; for an earlier head / review', () => {
  const v = verdict('blocked:codex', [noResult]);
  assert.deepEqual(tendStep(v, `## Review fixes\r\n- ${NOTE}\r\n`), { action: 'skip' });
  assert.deepEqual(tendStep(v, NOTE.replace(HEAD, 'd'.repeat(40))), { action: 'review', note: NOTE });
});

test('tendStep: no result on a pull request nobody should review again / skipped', () => {
  for (const other of [reason('hold:owner', 'draft'), reason('hold:owner', 'title-marker'), reason('hold:owner', 'auto-merge-off'), reason('wait:queue', 'in-merge-queue')]) {
    assert.deepEqual(tendStep(verdict('blocked:codex', [noResult, other]), ''), { action: 'skip' }, other.code);
  }
  assert.deepEqual(tendStep(verdict('blocked:not-open', [reason('blocked:not-open', 'not-open'), noResult]), ''), { action: 'skip' });
  assert.deepEqual(tendStep(verdict('wait:halt', [reason('wait:halt', 'halt-issue-open'), noResult]), ''), { action: 'skip' });
});

test('tendStep: every other unreadable review is skipped', () => {
  for (const code of ['review-status', 'invalid-findings-state', 'invalid-state', 'unsupported-format', 'ambiguous-summaries', 'findings-unverified']) {
    assert.deepEqual(tendStep(verdict('blocked:codex', [reason('blocked:codex', code)]), ''), { action: 'skip' }, code);
  }
});

test('tendStep: a collect-failed reason is an error, never a skip', () => {
  assert.deepEqual(tendStep(verdict('blocked:input', [reason('blocked:input', 'collect-failed', 'gh api failed')])), {
    error: 'collect-failed', detail: 'gh api failed',
  });
});

const manifest = (lane = {}) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'preview', auto_merge: true, tier: { default: 'hold', auto: ['**'] }, marker: 'Auto-Merged-By: r', ...lane } },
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

test('tendPulls: a missing or invalid manifest, or one whose lane is not a queue lane, is an error', () => {
  assert.equal(tendPulls(null, 'owner/repo', []).error, 'manifest-missing');
  assert.equal(tendPulls('{', 'owner/repo', []).error, 'manifest-json');
  const caller = JSON.parse(manifest());
  caller.lanes.runner.kind = 'caller';
  assert.equal(tendPulls(JSON.stringify(caller), 'owner/repo', []).error, 'manifest-invalid');
});

test('tendStep: the queue route / in the queue or held after a removal is skipped; a removal behind the base is an update', () => {
  assert.deepEqual(tendStep(verdict('wait:queue', [reason('wait:queue', 'in-merge-queue', 'QUEUED')])), { action: 'skip' });
  assert.deepEqual(tendStep(verdict('hold:owner', [reason('hold:owner', 'queue-failed', 'failed_checks at x')])), { action: 'skip' });
  assert.deepEqual(tendStep(verdict('hold:owner', [reason('hold:owner', 'queue-dequeued', 'manual at x')])), { action: 'skip' });
  assert.deepEqual(tendStep(verdict('update:base', [reason('update:base', 'queue-failed', 'failed_checks at x')])), { action: 'update' });
});
