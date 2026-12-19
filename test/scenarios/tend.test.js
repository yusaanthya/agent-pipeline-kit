// Behaviour scenarios for `tend`, entered through `main` with the fake world.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRun } from '../support/baseline.js';
import { SHAS } from '../support/fake-world.js';
import { headOf, listedPull, REPO, tend, trustManifestKey } from '../support/scenario.js';

const PINNED = 'a'.repeat(40);
const codes = (reasons) => reasons.map((r) => r.code);
const failing = { checks: [checkRun({ conclusion: 'failure' })] };
const promotion = { number: 90, state: 'open', head: { ref: 'preview', repo: { full_name: REPO } }, base: { ref: 'main' }, created_at: '2026-11-01T00:00:00Z' };
const manifestWith = (lane) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'auto', strong_review: [] }, max_changed_lines: null, marker: 'Auto-Merged-By: test-runner', ...lane } },
});
// Every private ref a collector fetched was deleted: three per collector run.
const refsDeleted = (world, runs) => {
  const deletes = world.calls.filter((c) => c.cmd === 'git' && c.args[2] === 'update-ref' && c.args[3] === '-d');
  assert.equal(deletes.length, 3 * runs);
};

test('tend: a clean queue pull request / checks pass and Codex reviewed the head / merge, no write, no ref left', async () => {
  const { code, result, world } = await tend([listedPull(3, 'a')]);
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'merge', pr: 3, headSha: headOf(3), verdict: 'merge', reasons: [], skipped: [], kit: PINNED });
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
  refsDeleted(world, 2);
});

test('tend: the required check failed / fix', async () => {
  const { code, result } = await tend([{ ...listedPull(3, 'a'), ...failing }]);
  assert.equal(code, 0);
  assert.equal(result.action, 'fix');
  assert.equal(result.verdict, 'fix:ci');
  assert.deepEqual(codes(result.reasons), ['check-failed']);
});

test('tend: the head does not contain the base tip / update', async () => {
  const { code, result } = await tend([listedPull(3, 'a')], { ancestor: { [SHAS.BASE]: 1 } });
  assert.equal(code, 0);
  assert.equal(result.action, 'update');
  assert.equal(result.verdict, 'update:base');
});

test('tend: the fix-round cap is reached on a failed check / mark with the note', async () => {
  const { code, result } = await tend([{ ...listedPull(3, 'a'), ...failing }], {
    blobs: { [trustManifestKey]: manifestWith({ max_fix_rounds: 1 }) }, firstParentLog: 'fix: x\n\nReview-fix-round: 1\n',
  });
  assert.equal(code, 0);
  assert.equal(result.action, 'mark');
  assert.equal(result.verdict, 'hold:owner');
  assert.deepEqual(codes(result.reasons), ['fix-round-cap', 'check-failed']);
  assert.equal(result.note, 'Fix-round cap reached; left for the owner.');
});

test('tend: no open queue pull request / none', async () => {
  const { code, result } = await tend([]);
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'none', skipped: [], kit: PINNED });
});

test('tend: a draft, a marked title and a held pull request come first / skipped with their verdicts, then the next one acts', async () => {
  const pulls = [
    listedPull(1, 'a', { draft: true, created_at: '2026-11-01T00:00:00Z' }),
    listedPull(2, 'b', { title: '[NEEDS-DECISION] feat: b', created_at: '2026-11-02T00:00:00Z' }),
    { ...listedPull(4, 'c', { created_at: '2026-11-03T00:00:00Z' }), item: '---\nmerge: owner\n---\n' },
    listedPull(3, 'd', { created_at: '2026-11-04T00:00:00Z' }),
  ];
  const { code, result } = await tend(pulls);
  assert.equal(code, 0);
  assert.equal(result.action, 'merge');
  assert.equal(result.pr, 3);
  assert.deepEqual(result.skipped.map((s) => [s.pr, s.verdict, codes(s.reasons)]), [
    [1, 'hold:owner', ['draft']], [2, 'hold:owner', ['title-marker']], [4, 'hold:owner', ['queue-merge-owner']],
  ]);
});

test('tend: a promotion pull request is open / every queue pull request waits for the freeze / none', async () => {
  const { code, result } = await tend([listedPull(3, 'a'), listedPull(4, 'b')], { open: [promotion] });
  assert.equal(code, 0);
  assert.equal(result.action, 'none');
  assert.deepEqual(result.skipped.map((s) => [s.pr, s.verdict, codes(s.reasons)]), [[3, 'wait:freeze', ['promotion-open']], [4, 'wait:freeze', ['promotion-open']]]);
});

test('tend: the lane has auto_merge false / every pull request is held / none', async () => {
  const { code, result } = await tend([listedPull(3, 'a'), { ...listedPull(4, 'b'), ...failing }], { blobs: { [trustManifestKey]: manifestWith({ auto_merge: false }) } });
  assert.equal(code, 0);
  assert.equal(result.action, 'none');
  assert.deepEqual(result.skipped.map((s) => s.verdict), ['hold:owner', 'hold:owner']);
});

test('tend: oldest first by creation time; other bases, forks and other heads are not evaluated', async () => {
  const pulls = [
    { ...listedPull(2, 'b', { created_at: '2026-11-05T00:00:00Z' }), ...failing },
    listedPull(5, 'e', { created_at: '2026-11-04T00:00:00+08:00' }),
  ];
  const others = [
    listedPull(1, 'a', { base: { ref: 'other' }, created_at: '2026-11-01T00:00:00Z' }),
    listedPull(6, 'f', { head: { sha: headOf(6), ref: 'claude/item-f', repo: { full_name: 'someone/repo' } }, created_at: '2026-11-01T00:00:00Z' }),
    listedPull(7, 'g', { head: { sha: headOf(7), ref: 'feature/g', repo: { full_name: REPO } }, created_at: '2026-11-01T00:00:00Z' }),
  ];
  const { result, world } = await tend(pulls, { open: others });
  assert.equal(result.action, 'merge');
  assert.equal(result.pr, 5);
  assert.deepEqual(result.skipped, []);
  const evaluated = world.calls.filter((c) => c.cmd === 'gh' && /\/pulls\/\d+$/.test(c.args.at(-1))).map((c) => c.args.at(-1));
  assert.deepEqual(evaluated, [`/repos/${REPO}/pulls/5`]);
});

test('tend: listing the open pull requests fails / error, exit 1, no answer', async () => {
  const { code, result } = await tend([], { rest: { [`/repos/${REPO}/pulls?state=open`]: { message: 'Bad credentials' } } });
  assert.equal(code, 1);
  assert.equal(result.error, 'collect-failed');
  assert.equal(result.action, undefined);
  assert.equal(result.skipped, undefined);
});

test('tend: evaluating a later pull request fails after one was skipped / error, not a skip, no partial answer', async () => {
  const pulls = [listedPull(1, 'a', { draft: true, created_at: '2026-11-01T00:00:00Z' }), listedPull(2, 'b', { created_at: '2026-11-02T00:00:00Z' })];
  const { code, result, world } = await tend(pulls, { rest: { [`/repos/${REPO}/pulls/2/reviews`]: { message: 'Server Error' } } });
  assert.equal(code, 1);
  assert.equal(result.error, 'collect-failed');
  assert.match(result.detail, /^pull request #2: /);
  assert.deepEqual(Object.keys(result), ['error', 'detail', 'kit']);
  refsDeleted(world, 3);
});

test('tend: the manifest has no queue lane, or is not valid JSON / error, exit 1', async () => {
  const caller = JSON.parse(manifestWith({}));
  caller.lanes.runner.kind = 'caller';
  for (const [text, error] of [[JSON.stringify(caller), 'no-queue-lane'], ['{not json', 'manifest-json']]) {
    const { code, result } = await tend([listedPull(3, 'a')], { blobs: { [trustManifestKey]: text } });
    assert.equal(code, 1);
    assert.equal(result.error, error);
  }
});

for (const [name, argv] of [
  ['--pr', ['tend', '--repo', REPO, '--repo-dir', '/work/clone', '--pr', '3']],
  ['--manifest', ['tend', '--repo', REPO, '--repo-dir', '/work/clone', '--manifest', '/tmp/m.json']],
  ['no --repo-dir', ['tend', '--repo', REPO]],
  ['an invalid --repo', ['tend', '--repo', 'owner', '--repo-dir', '/work/clone']],
]) {
  test(`tend: ${name} / invalid arguments / usage error, exit 2, nothing read`, async () => {
    const { code, out, err, world } = await tend([], {}, argv);
    assert.equal(code, 2);
    assert.deepEqual(out, []);
    assert.match(err.join('\n'), /usage: agent-pipeline-gate evaluate[\s\S]*agent-pipeline-gate tend [\s\S]*agent-pipeline-gate batch [\s\S]*agent-pipeline-gate pick /);
    assert.equal(world.calls.length, 0);
  });
}

// `batch` builds what `tend` asks for. With the fake world no lane sets max_batch,
// so `tend` never asks for a batch; the batches themselves run against real git
// in test/smoke/batch-real-git.test.js.
const batchArgv = ['batch', '--repo', REPO, '--repo-dir', '/work/clone'];
const noWrite = (world) => {
  assert.equal(world.calls.filter((c) => c.cmd === 'git' && c.args[2] === 'push').length, 0);
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
};

test('batch: tend asks for another action / refused with tend-first, exit 1, nothing pushed', async () => {
  const { code, result, world } = await tend([{ ...listedPull(3, 'a'), ...failing }], {}, batchArgv);
  assert.equal(code, 1);
  assert.deepEqual(result, { created: false, reason: 'tend-first', detail: 'tend asks to fix pull request #3', kit: PINNED });
  noWrite(world);
});

test('batch: no pull request needs a batch test / refused with nothing-to-test, exit 1, nothing pushed', async () => {
  for (const pulls of [[], [listedPull(3, 'a', { draft: true })]]) {
    const { code, result, world } = await tend(pulls, {}, batchArgv);
    assert.equal(code, 1);
    assert.deepEqual(result, { created: false, reason: 'nothing-to-test', kit: PINNED });
    noWrite(world);
  }
});

test('batch: a pull request cannot be evaluated / error, exit 1, no answer', async () => {
  const { code, result, world } = await tend([listedPull(3, 'a')], { rest: { [`/repos/${REPO}/pulls/3/reviews`]: { message: 'Server Error' } } }, batchArgv);
  assert.equal(code, 1);
  assert.equal(result.error, 'collect-failed');
  assert.equal(result.created, undefined);
  noWrite(world);
});
