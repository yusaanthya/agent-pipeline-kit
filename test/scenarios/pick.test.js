// Behaviour scenarios for `pick`, entered through `main` with the fake world and a set clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHAS } from '../support/fake-world.js';
import { itemText, listedPull, pickQueue, REPO, trustManifestKey } from '../support/scenario.js';

const PINNED = 'a'.repeat(40);
const NOW = Date.parse('2026-12-09T12:00:00Z');
const TIP = '5'.repeat(40);
const manifestWith = (lane) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'auto', strong_review: [] }, max_changed_lines: null, marker: 'Auto-Merged-By: test-runner', ...lane } },
});
const claim = (id, age) => ({ branches: [{ name: `claude/item-${id}`, sha: TIP }], dates: { [TIP]: new Date(NOW - age).toISOString() }, now: NOW });

test('pick: two ready items / the earlier created is selected / item with the base commit, no write, no ref left', async () => {
  const items = { b: itemText('b', { created: '2026-11-01T00:00:00Z' }), a: itemText('a', { created: '2026-11-02T00:00:00Z' }) };
  const { code, result, world } = await pickQueue({ items });
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'item', id: 'b', base: 'main', baseSha: SHAS.BASE, skipped: [], kit: PINNED });
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
  const deletes = world.calls.filter((c) => c.cmd === 'git' && c.args[2] === 'update-ref' && c.args[3] === '-d');
  assert.equal(deletes.length, 3);
});

test('pick: a claim branch without a pull request, 2 hours old / stop claim-in-progress; 3 hours old / stop orphaned-claim', async () => {
  const young = await pickQueue({ items: { a: itemText('a') }, ...claim('x', 2 * 3600 * 1000) });
  assert.equal(young.code, 0);
  assert.deepEqual(young.result, { action: 'stop', reason: 'claim-in-progress', detail: 'claude/item-x', kit: PINNED });
  const old = await pickQueue({ items: { a: itemText('a') }, ...claim('x', 3 * 3600 * 1000) });
  assert.equal(old.code, 0);
  assert.deepEqual(old.result, { action: 'stop', reason: 'orphaned-claim', detail: 'claude/item-x', kit: PINNED });
});

test('pick: as many open queue pull requests as max_open / stop open-cap', async () => {
  const pulls = [listedPull(1, 'x'), listedPull(2, 'y')];
  const { code, result } = await pickQueue({ items: { a: itemText('a') }, pulls }, { blobs: { [trustManifestKey]: manifestWith({ max_open: 2 }) } });
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'stop', reason: 'open-cap', detail: '2 >= 2', kit: PINNED });
});

test('pick: the only ready item depends on one with an open pull request / none waiting', async () => {
  const items = { a: itemText('a', { dependsOn: '["c"]' }), c: itemText('c') };
  const { code, result } = await pickQueue({ items, pulls: [listedPull(1, 'c')] });
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'none', reason: 'waiting', skipped: [{ item: 'a', reason: 'dependency-unmerged', detail: 'c' }], kit: PINNED });
});

test('pick: the dependency was merged and later reverted on the base / none empty', async () => {
  const items = { a: itemText('a', { dependsOn: '[c]' }), c: itemText('c') };
  const merged = listedPull(4, 'c', { state: 'closed', merged_at: '2026-11-20T00:00:00Z', merge_commit_sha: SHAS.MB });
  const log = `${SHAS.BASE} ${SHAS.MB}\nRevert "feat: c" (#5)\n\nReverts ${REPO}#4\n\0${SHAS.MB}\nfeat: c (#4)\n\0`;
  const { code, result } = await pickQueue({ items, pulls: [merged], log });
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'none', reason: 'empty', skipped: [{ item: 'a', reason: 'dependency-reverted', detail: 'c' }], kit: PINNED });
  const kept = await pickQueue({ items, pulls: [merged], log: `${SHAS.BASE} ${SHAS.MB}\ndocs: x\n\0${SHAS.MB}\nfeat: c (#4)\n\0` });
  assert.equal(kept.result.id, 'a');
});

test('pick: no item in the queue folder / none empty', async () => {
  const { code, result } = await pickQueue();
  assert.equal(code, 0);
  assert.deepEqual(result, { action: 'none', reason: 'empty', skipped: [], kit: PINNED });
});

test('pick: listing the branches fails / error, exit 1, no answer', async () => {
  const { code, result, world } = await pickQueue({ items: { a: itemText('a') } }, { rest: { [`/repos/${REPO}/branches`]: { message: 'Bad credentials' } } });
  assert.equal(code, 1);
  assert.deepEqual(Object.keys(result), ['error', 'detail', 'kit']);
  assert.equal(result.error, 'collect-failed');
  const deletes = world.calls.filter((c) => c.cmd === 'git' && c.args[2] === 'update-ref' && c.args[3] === '-d');
  assert.equal(deletes.length, 3);
});

test('pick: the manifest is missing / error, exit 1', async () => {
  const { code, result } = await pickQueue({}, { blobs: { [trustManifestKey]: undefined } });
  assert.equal(code, 1);
  assert.equal(result.error, 'manifest-missing');
});

for (const [name, argv] of [
  ['--lane', ['pick', '--repo', REPO, '--repo-dir', '/work/clone', '--lane', 'runner']],
  ['no --repo', ['pick', '--repo-dir', '/work/clone']],
]) {
  test(`pick: ${name} / invalid arguments / usage error, exit 2, nothing read`, async () => {
    const { code, out, world } = await pickQueue({}, {}, argv);
    assert.equal(code, 2);
    assert.deepEqual(out, []);
    assert.equal(world.calls.length, 0);
  });
}
