import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimsWithoutPull, pick } from '../../src/core/pick.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const HOUR = 3600 * 1000;
const BASE_SHA = 'b'.repeat(40);
const sha = (n) => n.toString(16).padStart(40, '0');

const BODY = '## Goal\n\nx\n\n## Acceptance criteria\n\n- x\n\n## Out of scope\n\n- y\n';
const itemText = (id, { status = 'ready', created = '2026-11-16T22:10:00+08:00', dependsOn, extra = '' } = {}) => [
  '---', `id: ${id}`, `status: ${status}`, `created: ${created}`,
  ...(dependsOn === undefined ? [] : [`dependsOn: ${dependsOn}`]), ...(extra ? [extra] : []), '---', BODY,
].join('\n');

const manifest = (lane = {}) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'auto', strong_review: [] }, max_changed_lines: null, marker: 'Auto-Merged-By: r', ...lane } },
});

// A pull request of this repository from the item's claim branch, closed unless `extra` says otherwise.
const pull = (number, id, extra = {}) => ({
  number, state: 'closed', headRef: `claude/item-${id}`, headRepo: 'owner/repo', baseRef: 'main', title: `feat: ${id}`,
  createdAt: '2026-11-20T00:00:00Z', mergedAt: null, mergeCommit: null, ...extra,
});
const merged = (number, id, mergeCommit, extra = {}) => pull(number, id, { mergedAt: '2026-11-20T01:00:00Z', mergeCommit, ...extra });
const open = (number, id, extra = {}) => pull(number, id, { state: 'open', ...extra });

// A first-parent history of the base, oldest first; the tip is the last message.
const history = (messages) => messages.map((message, i) => ({ sha: sha(i + 1), parents: i === 0 ? [] : [sha(i)], message })).reverse();

function input({ items = {}, entries = [], branches = [], pulls = [], claimDates = {}, baseLog = history(['base']), lane = {}, manifestText = manifest(lane) } = {}) {
  return {
    manifestText,
    repo: 'owner/repo',
    now: NOW,
    base: { ref: 'main', sha: BASE_SHA },
    entries: [...Object.entries(items).map(([name, text]) => ({ name: `${name}.md`, type: 'blob', text })), ...entries],
    branches,
    pulls,
    claimDates,
    baseLog,
  };
}

const branch = (id) => ({ name: `claude/item-${id}`, sha: sha(900) });

// Stops.
test('pick: a claim branch without a pull request under 3 hours old / stop claim-in-progress', () => {
  const result = pick(input({ items: { a: itemText('a') }, branches: [branch('x')], claimDates: { 'claude/item-x': new Date(NOW - 3 * HOUR + 1000).toISOString() } }));
  assert.deepEqual(result, { action: 'stop', reason: 'claim-in-progress', detail: 'claude/item-x' });
});

test('pick: a claim branch without a pull request 3 hours old or older / stop orphaned-claim, before a claim in progress', () => {
  const dates = { 'claude/item-x': new Date(NOW - 3 * HOUR).toISOString(), 'claude/item-y': new Date(NOW - HOUR).toISOString() };
  assert.deepEqual(pick(input({ branches: [branch('x')], claimDates: dates })), { action: 'stop', reason: 'orphaned-claim', detail: 'claude/item-x' });
  assert.deepEqual(pick(input({ branches: [branch('y'), branch('x')], claimDates: dates })), { action: 'stop', reason: 'orphaned-claim', detail: 'claude/item-x' });
});

test('pick: a claim branch with a pull request in any state is no stop; a fork pull request does not count', () => {
  for (const p of [open(1, 'x'), pull(1, 'x'), merged(1, 'x', sha(1))]) {
    assert.equal(pick(input({ branches: [branch('x')], pulls: [p] })).action, 'none', p.state);
  }
  const fork = open(1, 'x', { headRepo: 'someone/repo' });
  assert.equal(pick(input({ branches: [branch('x')], pulls: [fork], claimDates: { 'claude/item-x': new Date(NOW).toISOString() } })).reason, 'claim-in-progress');
});

test('pick: a claim date that cannot be read / the query cannot be evaluated / error', () => {
  assert.equal(pick(input({ branches: [branch('x')], claimDates: {} })).error, 'claim-date');
  assert.equal(pick(input({ branches: [branch('x')], claimDates: { 'claude/item-x': 'yesterday' } })).error, 'claim-date');
});

test('pick: open queue pull requests reach max_open / stop open-cap; under it, without it, or from forks / no stop', () => {
  const pulls = [open(1, 'x', { baseRef: 'other' }), open(2, 'y'), open(3, 'z', { headRepo: 'someone/repo' }), pull(4, 'w'), open(5, 'feature', { headRef: 'feature/x' })];
  assert.deepEqual(pick(input({ pulls, lane: { max_open: 2 } })), { action: 'stop', reason: 'open-cap', detail: '2 >= 2' });
  assert.equal(pick(input({ pulls, lane: { max_open: 3 } })).action, 'none');
  assert.equal(pick(input({ pulls })).action, 'none');
});

// Selection.
test('pick: the earliest created as an instant, then the id / item with the base commit', () => {
  const items = {
    b: itemText('b', { created: '2026-11-16T15:00:00Z' }),
    a: itemText('a', { created: '2026-11-16T22:10:00+08:00' }),
    c: itemText('c', { created: '2026-11-16T14:10:00Z' }),
  };
  assert.deepEqual(pick(input({ items })), { action: 'item', id: 'a', base: 'main', baseSha: BASE_SHA, skipped: [] });
});

test('pick: claimed items, by a branch or by a pull request in any state, and items not ready (a hyphenated status included) are not selected; a fork does not claim', () => {
  const items = {
    a: itemText('a', { created: '2026-11-01T00:00:00Z' }),
    b: itemText('b', { created: '2026-11-02T00:00:00Z' }),
    c: itemText('c', { created: '2026-11-03T00:00:00Z' }),
    d: itemText('d', { created: '2026-11-04T00:00:00Z', status: 'hold' }),
    e: itemText('e', { created: '2026-11-05T00:00:00Z', status: 'done' }),
    f: itemText('f', { created: '2026-11-06T00:00:00Z' }),
    g: itemText('g', { created: '2026-11-01T12:00:00Z', status: 'needs-art' }),
  };
  const pulls = [open(1, 'b'), pull(2, 'c'), open(3, 'f', { headRepo: 'someone/repo' })];
  assert.equal(pick(input({ items, branches: [branch('a')], pulls: [...pulls, pull(4, 'a')] })).id, 'f');
});

test('pick: a dependency merged into the base / satisfied, in both list forms', () => {
  for (const dependsOn of ['["c"]', '[c]']) {
    const items = { a: itemText('a', { dependsOn }), c: itemText('c') };
    assert.deepEqual(pick(input({ items, pulls: [merged(1, 'c', sha(2))], baseLog: history(['base', 'feat: c (#1)', 'docs: x']) })).id, 'a', dependsOn);
  }
});

test('pick: a dependency with an open pull request / none waiting', () => {
  const items = { a: itemText('a', { dependsOn: '[c]' }), c: itemText('c') };
  assert.deepEqual(pick(input({ items, pulls: [open(1, 'c')] })), {
    action: 'none', reason: 'waiting', skipped: [{ item: 'a', reason: 'dependency-unmerged', detail: 'c' }],
  });
});

test('pick: an unclaimed ready dependency is selected first and its dependent waits', () => {
  const items = { a: itemText('a', { dependsOn: '[c]', created: '2026-11-01T00:00:00Z' }), c: itemText('c', { created: '2026-11-02T00:00:00Z' }) };
  assert.deepEqual(pick(input({ items })), {
    action: 'item', id: 'c', base: 'main', baseSha: BASE_SHA, skipped: [{ item: 'a', reason: 'dependency-unmerged', detail: 'c' }],
  });
});

test('pick: no item / none empty', () => {
  assert.deepEqual(pick(input()), { action: 'none', reason: 'empty', skipped: [] });
  assert.deepEqual(pick(input({ entries: [{ name: '.gitkeep', type: 'blob', text: '' }, { name: 'notes.txt', type: 'blob', text: 'x' }, { name: 'sub.md', type: 'tree', text: null }] })), {
    action: 'none', reason: 'empty', skipped: [],
  });
});

test('pick empty: the item file is invalid, in any status / listed in skipped', () => {
  const result = pick(input({ items: { a: itemText('a').replace('## Goal', 'Goal'), b: itemText('x', { status: 'done' }) } }));
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'empty');
  assert.deepEqual(result.skipped.map((s) => [s.item, s.reason]), [['a', 'invalid'], ['b', 'invalid']]);
});

test('pick empty: dependsOn names a missing item / the item is invalid', () => {
  const result = pick(input({ items: { a: itemText('a', { dependsOn: '[c]' }) } }));
  assert.equal(result.reason, 'empty');
  assert.deepEqual(result.skipped, [{ item: 'a', reason: 'invalid', detail: 'dependsOn: names a missing item c' }]);
});

const emptyCases = [
  ['a dependency whose file is invalid', { c: itemText('c').replace('## Goal', 'Goal') }, [], 'dependency-invalid', 'c'],
  ['an unclaimed dependency that is not ready', { c: itemText('c', { status: 'done' }) }, [], 'dependency-not-ready', 'c'],
  ['a dependency closed without merging', { c: itemText('c') }, [pull(1, 'c')], 'dependency-closed', 'c'],
  ['a dependency merged into another base', { c: itemText('c') }, [merged(1, 'c', sha(9), { baseRef: 'other' })], 'dependency-closed', 'c'],
  ['a chain whose deeper dependency was closed', { c: itemText('c', { dependsOn: '[d]' }), d: itemText('d') }, [pull(1, 'd')], 'dependency-closed', 'd'],
  ['a chain whose deeper dependency is not ready', { c: itemText('c', { dependsOn: '[d]' }), d: itemText('d', { status: 'hold' }) }, [], 'dependency-not-ready', 'd'],
];

for (const [name, deps, pulls, reason, detail] of emptyCases) {
  test(`pick empty: ${name}`, () => {
    const items = { a: itemText('a', { dependsOn: '[c]' }), ...deps };
    const result = pick(input({ items, pulls }));
    assert.equal(result.action, 'none');
    assert.equal(result.reason, 'empty');
    assert.deepEqual(result.skipped.find((s) => s.item === 'a'), { item: 'a', reason, detail });
  });
}

test('pick empty: a cycle, and an item that depends on itself', () => {
  const cycle = pick(input({ items: { a: itemText('a', { dependsOn: '[b]' }), b: itemText('b', { dependsOn: '[a]' }) } }));
  assert.equal(cycle.reason, 'empty');
  assert.deepEqual(cycle.skipped.map((s) => [s.item, s.reason]), [['a', 'dependency-cycle'], ['b', 'dependency-cycle']]);
  const self = pick(input({ items: { a: itemText('a', { dependsOn: '[a]' }) } }));
  assert.deepEqual(self, { action: 'none', reason: 'empty', skipped: [{ item: 'a', reason: 'dependency-cycle', detail: 'a' }] });
});

test('pick: one item waits and another can never be selected / none waiting', () => {
  const items = { a: itemText('a', { dependsOn: '[c]' }), b: itemText('b', { dependsOn: '[d]' }), c: itemText('c'), d: itemText('d') };
  const result = pick(input({ items, pulls: [open(1, 'c'), pull(2, 'd')] }));
  assert.equal(result.reason, 'waiting');
  assert.deepEqual(result.skipped, [{ item: 'a', reason: 'dependency-unmerged', detail: 'c' }, { item: 'b', reason: 'dependency-closed', detail: 'd' }]);
});

// The revert rule.
const revertCase = (messages, extra = {}) => {
  const items = { a: itemText('a', { dependsOn: '[c]' }), c: itemText('c') };
  return pick(input({ items, pulls: [merged(12, 'c', sha(2), extra)], baseLog: history(['base', 'feat: c (#12)', ...messages]) }));
};

test('pick revert: GitHub\'s default revert title of a squash-merged pull request, Revert "<title> (#n)" (#m) / dependency-reverted', () => {
  const result = revertCase(['Revert "feat: c (#12)" (#13)\n\n* Revert "feat: c (#12)"\n\nThis reverts commit 0.\n']);
  assert.deepEqual(result.skipped, [{ item: 'a', reason: 'dependency-reverted', detail: 'c' }]);
});

test('pick revert: a revert of another pull request whose title only starts with this title does not count', () => {
  // This pull request is "feat: c"; the reverted ones were "feat: c2" and "feat: c d".
  for (const message of ['Revert "feat: c2 (#20)" (#21)', 'Revert "feat: c2"', 'Revert "feat: c d (#20)" (#21)']) {
    assert.equal(revertCase([message]).id, 'a', message);
  }
});

test('pick revert: a revert of another pull request whose title is only a shorter prefix of this title does not count', () => {
  // This pull request is "feat: c long"; the reverted one was "feat: c".
  assert.equal(revertCase(['Revert "feat: c (#20)" (#21)'], { title: 'feat: c long' }).id, 'a');
});

test('pick revert: a later commit on the base with "Reverts <repo>#<n>" or a title starting with Revert "<title>" / dependency-reverted', () => {
  for (const message of ['Revert "feat: c" (#13)\n\nReverts owner/repo#12\n', 'revert: x\n\nReverts Owner/Repo#12', 'Revert "feat: c"\n\nThis reverts commit 0.\n']) {
    const result = revertCase(['docs: y', message]);
    assert.equal(result.reason, 'empty', message);
    assert.deepEqual(result.skipped, [{ item: 'a', reason: 'dependency-reverted', detail: 'c' }], message);
  }
});

test('pick revert: another pull request number, another repository, another title, or an earlier commit / not reverted', () => {
  for (const message of ['x\n\nReverts owner/repo#123', 'x\n\nReverts owner/other#12', 'docs: Revert "feat: c"']) {
    assert.equal(revertCase([message]).id, 'a', message);
  }
  // The same title reverted before this pull request merged.
  const items = { a: itemText('a', { dependsOn: '[c]' }), c: itemText('c') };
  const log = history(['base', 'Revert "feat: c"', 'feat: c (#12)']);
  assert.equal(pick(input({ items, pulls: [merged(12, 'c', sha(3))], baseLog: log })).id, 'a');
});

test('pick revert: a later commit on a merged side branch counts', () => {
  const items = { a: itemText('a', { dependsOn: '[c]' }), c: itemText('c') };
  const log = [
    { sha: sha(5), parents: [sha(3), sha(4)], message: 'Merge pull request #13' },
    { sha: sha(4), parents: [sha(2)], message: 'Revert "feat: c"\n' },
    { sha: sha(3), parents: [sha(2)], message: 'docs: x' },
    { sha: sha(2), parents: [sha(1)], message: 'feat: c (#12)' },
    { sha: sha(1), parents: [], message: 'base' },
  ];
  assert.equal(pick(input({ items, pulls: [merged(12, 'c', sha(2))], baseLog: log })).skipped[0].reason, 'dependency-reverted');
});

test('pick revert: a reverted pull request and a later one merged from the same branch / satisfied', () => {
  const items = { a: itemText('a', { dependsOn: '[c]' }), c: itemText('c') };
  const log = history(['base', 'feat: c (#12)', 'x\n\nReverts owner/repo#12', 'feat: c (#14)']);
  assert.equal(pick(input({ items, pulls: [merged(12, 'c', sha(2)), merged(14, 'c', sha(4))], baseLog: log })).id, 'a');
});

test('pick: the merge commit of a dependency is not on the base / cannot be evaluated / error', () => {
  const result = revertCase([], { mergeCommit: sha(77) });
  assert.equal(result.error, 'merge-commit-not-on-base');
});

test('pick: a manifest that is missing, invalid or has no queue lane / error', () => {
  assert.equal(pick(input({ manifestText: null })).error, 'manifest-missing');
  assert.equal(pick(input({ manifestText: '{' })).error, 'manifest-json');
  const caller = JSON.parse(manifest());
  caller.lanes.runner.kind = 'caller';
  assert.equal(pick(input({ manifestText: JSON.stringify(caller) })).error, 'no-queue-lane');
});

test('claimsWithoutPull: claim branches of this repository with no pull request from them in this repository', () => {
  const branches = [branch('a'), branch('b'), branch('c'), { name: 'main', sha: sha(1) }];
  const pulls = [pull(1, 'a'), open(2, 'b', { headRepo: 'someone/repo' })];
  assert.deepEqual(claimsWithoutPull('owner/repo', branches, pulls), [branch('b'), branch('c')]);
});
