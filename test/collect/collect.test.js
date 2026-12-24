import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collect, collectPick, collectTend } from '../../src/collect/collect.js';
import { evaluate } from '../../src/core/verdict.js';
import { makeWorld, SHAS } from '../support/fake-world.js';

const opts = (extra = {}) => ({ repo: 'owner/repo', prNumber: 7, repoDir: '/work/clone', ...extra });
const deps = (world, extra = {}) => ({ run: world.run, readFile: async () => { throw new Error('no file'); }, pid: 4242, ...extra });
const gitCalls = (world) => world.calls.filter((c) => c.cmd === 'git');
const ghPaths = (world) => world.calls.filter((c) => c.cmd === 'gh').map((c) => c.args[c.args.length - 1]);

test('live: builds a GateInput that the core evaluates to merge', async () => {
  const world = makeWorld();
  const input = await collect(opts(), deps(world));
  assert.equal(input.schema, 1);
  assert.equal(input.repo, 'owner/repo');
  assert.equal(input.asOf, null);
  assert.deepEqual(input.pr, {
    number: 7, state: 'open', merged: false, draft: false, title: 'feat: add x',
    body: null, headRepo: 'owner/repo', headRef: 'claude/item-sim-1', headSha: SHAS.HEAD, baseRef: 'main', mergeable: true,
  });
  assert.equal(input.baseSha, SHAS.BASE);
  assert.equal(input.baseIsAncestor, true);
  assert.equal(input.queueItemText, '---\nmerge: runner\n---\n');
  assert.deepEqual(input.files, [
    { path: 'src/x.go', pathBytesOk: true, status: 'M', baseMode: '100644', headMode: '100644', headHasNul: false, added: 3, deleted: 1 },
    { path: '.agent-line/reports/sim-1.md', pathBytesOk: true, status: 'A', baseMode: null, headMode: '100644', headHasNul: false, added: 10, deleted: 0 },
  ]);
  assert.deepEqual(input.limits, []);
  assert.equal(input.mergeMessage, null);
  assert.deepEqual(input.haltIssues, []);
  assert.deepEqual(input.pulls, [{ number: 9, headRef: 'preview', headRepo: 'owner/repo', baseRef: 'main', createdAt: '2026-11-01T00:00:00Z', closedAt: null }]);
  // The open promotion pull request feeds the freeze; the collector only collects.
  assert.equal(evaluate(input).verdict, 'wait:freeze');
});

test('collect 1: every call is execFile-style with an argument array', async () => {
  const world = makeWorld();
  await collect(opts(), deps(world));
  assert.ok(world.calls.length > 10);
  for (const call of world.calls) {
    assert.ok(['git', 'gh'].includes(call.cmd));
    assert.ok(Array.isArray(call.args));
    assert.ok(call.args.every((a) => typeof a === 'string'));
  }
  for (const call of gitCalls(world)) assert.deepEqual(call.args.slice(0, 2), ['-C', '/work/clone']);
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) {
    assert.deepEqual(call.args.slice(0, 5), ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json']);
  }
});

test('collect 2: the manifest is read from the trust ref, never from the head ref or the working tree', async () => {
  const world = makeWorld();
  await collect(opts(), deps(world));
  const reads = gitCalls(world).filter((c) => c.args[2] === 'cat-file').map((c) => c.args.slice(3).join(' '));
  assert.ok(reads.some((r) => r === `-e ${world.ns}/trust:.agent-line/manifest.json`));
  assert.ok(reads.some((r) => r === `blob ${world.ns}/trust:.agent-line/manifest.json`));
  assert.ok(!reads.some((r) => r.includes(`${world.ns}/head:`) || r.includes(`${world.ns}/base:.agent-line/manifest`)));
});

test('collect 2b: a manifest file given on the command line replaces the trust ref', async () => {
  const world = makeWorld();
  const input = await collect(opts({ manifestFile: '/tmp/m.json' }), deps(world, { readFile: async (p) => { assert.equal(p, '/tmp/m.json'); return '{"x":1}'; } }));
  assert.equal(input.manifestText, '{"x":1}');
  assert.ok(!gitCalls(world).some((c) => c.args.join(' ').includes('manifest.json')));
});

test('collect 2c: an absent manifest is null', async () => {
  const world = makeWorld({ blobs: { [`refs/agent-pipeline-kit/4242/trust:.agent-line/manifest.json`]: undefined } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.manifestText, null);
});

test('collect 3: a fetched head that differs from the API head throws', async () => {
  const world = makeWorld({ refs: { [`refs/agent-pipeline-kit/4242/head`]: 'd'.repeat(40) } });
  await assert.rejects(collect(opts(), deps(world)), /head/i);
});

test('collect 4: the evaluated head SHA is the API head, even when a Codex summary names another', async () => {
  const other = 'c'.repeat(40);
  const summary = {
    id: 1, user: { id: 199175422, login: 'chatgpt-codex-connector[bot]' },
    body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: other, status: 'completed', has_any_findings: false, has_unresolved_findings: false } })} -->`,
  };
  const world = makeWorld({ rest: { '/repos/owner/repo/issues/7/comments': [summary] } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.pr.headSha, SHAS.HEAD);
  assert.equal(evaluate(input).codex.code, 'stale-review');
});

test('collect 5: only pull request N comments and reviews are requested', async () => {
  const world = makeWorld();
  await collect(opts(), deps(world));
  const paths = ghPaths(world);
  for (const p of ['/repos/owner/repo/issues/7/comments', '/repos/owner/repo/pulls/7/comments', '/repos/owner/repo/pulls/7/reviews']) {
    assert.ok(paths.some((x) => x.startsWith(`${p}?per_page=100&page=1`)), p);
  }
  assert.ok(!paths.some((p) => /\/(issues|pulls)\/(?!7\b)\d+\//.test(p)));
});

test('collect 6: pagination reads a second page after 100 items and stops after a short page', async () => {
  const items = Array.from({ length: 101 }, (_, i) => ({ id: i + 1, user: { id: 5, login: 'x' }, body: 'c' }));
  const world = makeWorld({ rest: { '/repos/owner/repo/issues/7/comments': items } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.codex.comments.length, 101);
  const pages = ghPaths(world).filter((p) => p.startsWith('/repos/owner/repo/issues/7/comments'));
  assert.equal(pages.length, 2);
  assert.ok(pages[1].endsWith('page=2'));
});

test('collect 6b: exactly 100 items cost one more, empty, page', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { id: 5, login: 'x' }, body: 'c' }));
  const world = makeWorld({ rest: { '/repos/owner/repo/issues/7/comments': items } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.codex.comments.length, 100);
  assert.equal(ghPaths(world).filter((p) => p.startsWith('/repos/owner/repo/issues/7/comments')).length, 2);
});

test('collect 6c: more than 100 pages throws', async () => {
  const run = async (cmd, args) => {
    if (cmd === 'gh' && args[args.length - 1].includes('/comments')) {
      return { stdout: Buffer.from(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i })))), stderr: Buffer.alloc(0), code: 0 };
    }
    return makeWorld().run(cmd, args);
  };
  await assert.rejects(collect(opts(), { run, readFile: async () => '', pid: 4242 }), /pages/);
});

test('collect 6d: check runs are read from the check_runs key, all of them', async () => {
  const runs = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: 'check', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success' }));
  const world = makeWorld({ rest: { [`/repos/owner/repo/commits/${SHAS.HEAD}/check-runs?filter=all`]: { check_runs: runs } } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.checkRuns.length, 150);
});

test('collect 7: a gh non-zero exit throws', async () => {
  const failing = makeWorld();
  const run = async (cmd, args) => (cmd === 'gh' && args[args.length - 1].startsWith('/repos/owner/repo/pulls/7/reviews')
    ? { stdout: Buffer.alloc(0), stderr: Buffer.from('HTTP 502'), code: 1 }
    : failing.run(cmd, args));
  await assert.rejects(collect(opts(), { run, readFile: async () => '', pid: 4242 }), /HTTP 502|exit 1/);
});

test('collect 7b: a git non-zero exit throws', async () => {
  const world = makeWorld({ fetchCode: 128 });
  await assert.rejects(collect(opts(), deps(world)), /fetch/);
});

test('collect 7c: invalid JSON from gh throws', async () => {
  const world = makeWorld();
  const run = async (cmd, args) => (cmd === 'gh' && args[args.length - 1] === '/repos/owner/repo'
    ? { stdout: Buffer.from('not json'), stderr: Buffer.alloc(0), code: 0 }
    : world.run(cmd, args));
  await assert.rejects(collect(opts(), { run, readFile: async () => '', pid: 4242 }));
});

test('collect 7d: merge-base --is-ancestor exit codes: 1 is false, others throw', async () => {
  const world = makeWorld({ ancestor: { [SHAS.BASE]: 1 } });
  assert.equal((await collect(opts(), deps(world))).baseIsAncestor, false);
  const broken = makeWorld({ ancestor: { [SHAS.BASE]: 128 } });
  await assert.rejects(collect(opts(), deps(broken)));
});

test('collect 8: ref names with .., a leading - or a space throw before any git call', async () => {
  for (const base of ['a/../b', '-x', 'a b', '/x', 'a;b', '']) {
    const world = makeWorld({ pr: { base: { ref: base } } });
    await assert.rejects(collect(opts(), deps(world)), /ref/i, base);
    assert.equal(gitCalls(world).length, 0, base);
  }
  const world = makeWorld({ rest: { '/repos/owner/repo': { default_branch: '--upload-pack=x' } } });
  await assert.rejects(collect(opts(), deps(world)), /ref/i);
  assert.equal(gitCalls(world).length, 0);
});

test('collect 8b: a bad head SHA from the API throws before any git call', async () => {
  const world = makeWorld({ pr: { head: { sha: 'HEAD', ref: 'x', repo: { full_name: 'owner/repo' } } } });
  await assert.rejects(collect(opts(), deps(world)), /sha/i);
  assert.equal(gitCalls(world).length, 0);
});

test('collect 8c: bad options throw before any call', async () => {
  const world = makeWorld();
  for (const bad of [{ repo: 'owner' }, { repo: 'a/b/c' }, { repo: '../x' }, { repo: 'a/..' }, { prNumber: 0 }, { prNumber: 1.5 }, { prNumber: '7' }, { repoDir: '' }]) {
    await assert.rejects(collect(opts(bad), deps(world)), undefined, JSON.stringify(bad));
  }
  assert.equal(world.calls.length, 0);
});

test('collect 8d: the fetch uses explicit refspecs under the private namespace and never checks out', async () => {
  const world = makeWorld();
  await collect(opts(), deps(world));
  const fetch = gitCalls(world).find((c) => c.args[2] === 'fetch');
  assert.deepEqual(fetch.args.slice(2), [
    'fetch', '--no-tags', '--quiet', 'origin',
    `+refs/heads/main:${world.ns}/trust`, `+refs/heads/main:${world.ns}/base`, `+refs/pull/7/head:${world.ns}/head`,
  ]);
  for (const call of gitCalls(world)) {
    assert.ok(!['checkout', 'switch', 'merge', 'pull', 'reset', 'clone', 'worktree', 'push'].includes(call.args[2]), call.args[2]);
  }
});

test('collect 8e: the namespace refs are deleted afterwards, also after a failure', async () => {
  const world = makeWorld();
  await collect(opts(), deps(world));
  const deleted = gitCalls(world).filter((c) => c.args[2] === 'update-ref').map((c) => c.args[4]);
  assert.deepEqual(deleted.sort(), [`${world.ns}/base`, `${world.ns}/head`, `${world.ns}/trust`]);
  const failing = makeWorld({ refs: { [`refs/agent-pipeline-kit/4242/head`]: 'd'.repeat(40) } });
  await assert.rejects(collect(opts(), deps(failing)));
  assert.equal(gitCalls(failing).filter((c) => c.args[2] === 'update-ref').length, 3);
});

test('collect 8f: the diff is taken from the merge base to the head with the plan flags', async () => {
  const world = makeWorld();
  await collect(opts(), deps(world));
  const diffs = gitCalls(world).filter((c) => c.args[2] === 'diff').map((c) => c.args.slice(2));
  assert.deepEqual(diffs[0].slice(0, 7), ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv']);
  assert.deepEqual(diffs[1].slice(0, 6), ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']);
  for (const d of diffs) assert.deepEqual(d.slice(-3), [SHAS.MB, SHAS.HEAD, '--']);
});

test('collect 8g: a NUL byte in a head blob sets headHasNul', async () => {
  const world = makeWorld({ blobs: { [SHAS.S_NEW]: 'a\0b' } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.files[0].headHasNul, true);
});

test('collect 8h: a numstat entry missing for a raw entry throws', async () => {
  const world = makeWorld({ numstat: '3\t1\tsrc/x.go\0' });
  await assert.rejects(collect(opts(), deps(world)), /numstat/);
});

test('collect 8i: a non-queue head has no queue item and no queue read', async () => {
  const world = makeWorld({ pr: { head: { sha: SHAS.HEAD, ref: 'feature/x', repo: { full_name: 'owner/repo' } } } });
  const input = await collect(opts(), deps(world));
  assert.equal('queueItemText' in input, false);
  assert.ok(!gitCalls(world).some((c) => c.args.join(' ').includes('.agent-line/queue')));
});

test('collect 8j: an absent queue item is null', async () => {
  const world = makeWorld({ blobs: { [`${SHAS.BASE}:.agent-line/queue/sim-1.md`]: undefined } });
  assert.equal((await collect(opts(), deps(world))).queueItemText, null);
});

test('collect 8k: a pull request whose head repository was deleted has an empty head repository', async () => {
  const world = makeWorld({ pr: { head: { sha: SHAS.HEAD, ref: 'x', repo: null } } });
  assert.equal((await collect(opts(), deps(world))).pr.headRepo, '');
});

test('collect 8m: halt issues and open pull requests are mapped', async () => {
  const world = makeWorld({
    rest: {
      '/repos/owner/repo/issues?labels=pipeline-halt&state=open': [{ number: 3, created_at: '2026-11-02T00:00:00Z', closed_at: null }],
    },
  });
  const input = await collect(opts(), deps(world));
  assert.deepEqual(input.haltIssues, [{ number: 3, createdAt: '2026-11-02T00:00:00Z', closedAt: null }]);
});

// Replay.
const mergedPr = (extra = {}) => ({
  state: 'closed', merged: true, mergeable: null, merged_at: '2026-11-10T12:00:00Z', merge_commit_sha: SHAS.MERGE_COMMIT, ...extra,
});

test('collect 9: replay uses the first parent of the merge commit as the base and reconstructs the title', async () => {
  const world = makeWorld({
    pr: mergedPr({ title: 'feat: renamed later' }),
    rest: {
      '/repos/owner/repo/issues/7/timeline': [
        { event: 'labeled', created_at: '2026-11-10T11:00:00Z' },
        { event: 'renamed', created_at: '2026-11-10T11:59:00Z', rename: { from: 'a', to: 'b' } },
        { event: 'renamed', created_at: '2026-11-10T13:00:00Z', rename: { from: 'feat: original', to: 'feat: mid' } },
        { event: 'renamed', created_at: '2026-11-10T14:00:00Z', rename: { from: 'feat: mid', to: 'feat: renamed later' } },
      ],
      '/repos/owner/repo/issues?labels=pipeline-halt&state=all': [{ number: 3, created_at: '2026-11-02T00:00:00Z', closed_at: '2026-11-03T00:00:00Z' }],
      '/repos/owner/repo/pulls?state=all&base=main': [
        { number: 9, head: { ref: 'preview', repo: { full_name: 'owner/repo' } }, base: { ref: 'main' }, created_at: '2026-11-01T00:00:00Z', closed_at: '2026-11-11T00:00:00Z' },
        { number: 10, head: { ref: 'preview', repo: { full_name: 'fork/repo' } }, base: { ref: 'main' }, created_at: '2026-11-05T00:00:00Z', closed_at: null },
        { number: 11, head: { ref: 'other', repo: { full_name: 'owner/repo' } }, base: { ref: 'main' }, created_at: '2026-11-05T00:00:00Z', closed_at: null },
      ],
    },
  });
  const input = await collect(opts({ replay: true }), deps(world));
  assert.equal(input.asOf, '2026-11-10T12:00:00Z');
  assert.equal(input.baseSha, SHAS.PARENT);
  assert.equal(input.mergeMessage, 'feat: add x (#7)\n\nAuto-Merged-By: test-runner\n');
  assert.equal(input.mergeCommit, SHAS.MERGE_COMMIT);
  assert.equal(input.pr.title, 'feat: original');
  assert.equal(input.pr.draft, false);
  assert.equal(input.pr.mergeable, null);
  assert.equal(input.pr.merged, true);
  assert.deepEqual(input.limits, ['manifest-by-commit-date', 'halt-label-timing', 'freeze-retarget-unknown', 'reopen-history-unknown']);
  assert.deepEqual(input.haltIssues, [{ number: 3, createdAt: '2026-11-02T00:00:00Z', closedAt: '2026-11-03T00:00:00Z' }]);
  assert.deepEqual(input.pulls, [{ number: 9, headRef: 'preview', headRepo: 'owner/repo', baseRef: 'main', createdAt: '2026-11-01T00:00:00Z', closedAt: '2026-11-11T00:00:00Z' },
    { number: 10, headRef: 'preview', headRepo: 'fork/repo', baseRef: 'main', createdAt: '2026-11-05T00:00:00Z', closedAt: null }]);
  // A fork's promotion pull request freezes the replay like an in-repo one.
  assert.equal(evaluate(input).verdict, 'wait:freeze');
  // The queue item is read at the first parent, the manifest at the dated commit.
  const reads = gitCalls(world).filter((c) => c.args[2] === 'cat-file').map((c) => c.args[4]);
  assert.ok(reads.includes(`${SHAS.PARENT}:.agent-line/queue/sim-1.md`));
  assert.ok(reads.includes(`${SHAS.TRUST}:.agent-line/manifest.json`));
  const revList = gitCalls(world).find((c) => c.args[2] === 'rev-list');
  assert.deepEqual(revList.args.slice(2), ['rev-list', '-1', '--first-parent', '--before=2026-11-10T12:00:00Z', `${world.ns}/trust`]);
  // The diff and ancestry use the replayed base tip.
  const mb = gitCalls(world).find((c) => c.args[2] === 'merge-base' && c.args[3] !== '--is-ancestor');
  assert.deepEqual(mb.args.slice(3), [SHAS.PARENT, SHAS.HEAD]);
});

test('collect 9b: replay with a manifest file adds no manifest-by-commit-date limit', async () => {
  const world = makeWorld({ pr: mergedPr() });
  const input = await collect(opts({ replay: true, manifestFile: '/tmp/m.json' }), deps(world, { readFile: async () => JSON.stringify({ schema: 1 }) }));
  assert.ok(!input.limits.includes('manifest-by-commit-date'));
  assert.ok(!gitCalls(world).some((c) => c.args[2] === 'rev-list'));
  // An invalid manifest means no freeze lookup, no freeze limit.
  assert.ok(!input.limits.includes('freeze-retarget-unknown'));
});

test('collect 9c: replay of a pull request that is not merged throws', async () => {
  const world = makeWorld({ pr: { state: 'closed', merged: false } });
  await assert.rejects(collect(opts({ replay: true }), deps(world)), /merged/);
});

test('collect 9d: replay where the merge commit is not reachable from the base throws', async () => {
  const world = makeWorld({ pr: mergedPr(), ancestor: { [SHAS.MERGE_COMMIT]: 1 } });
  await assert.rejects(collect(opts({ replay: true }), deps(world)), /reachable/);
});

test('collect 9e: replay with a bad merge commit SHA throws before any git call', async () => {
  const world = makeWorld({ pr: mergedPr({ merge_commit_sha: null }) });
  await assert.rejects(collect(opts({ replay: true }), deps(world)), /merge/i);
  assert.equal(gitCalls(world).length, 0);
});

test('collect 9f: replay without a manifest commit before the merge has a null manifest', async () => {
  const world = makeWorld({ pr: mergedPr(), revList: '' });
  assert.equal((await collect(opts({ replay: true }), deps(world))).manifestText, null);
});

test('collect 9g: replay does not request open-state halt issues or open pull requests', async () => {
  const world = makeWorld({ pr: mergedPr() });
  await collect(opts({ replay: true }), deps(world));
  const paths = ghPaths(world);
  assert.ok(!paths.some((p) => p.includes('state=open')));
  assert.ok(paths.some((p) => p.includes('/issues?labels=pipeline-halt&state=all')));
});

test('collect 9i: replay reports that a halt issue closed and reopened around the merge is judged open', async () => {
  // Closed Tuesday, reopened Thursday, merged Wednesday: the API keeps no close time, so it reads as open.
  const world = makeWorld({
    pr: mergedPr({ merged_at: '2026-11-11T12:00:00Z' }),
    rest: {
      '/repos/owner/repo/issues?labels=pipeline-halt&state=all': [{ number: 3, created_at: '2026-11-02T00:00:00Z', closed_at: null }],
    },
  });
  const input = await collect(opts({ replay: true }), deps(world));
  assert.ok(input.limits.includes('reopen-history-unknown'));
  const verdict = evaluate(input);
  assert.equal(verdict.verdict, 'wait:halt');
  assert.ok(verdict.limits.includes('reopen-history-unknown'));
});

test('collect 9h: a rebase merge is not detected or flagged', async () => {
  const world = makeWorld({ pr: mergedPr() });
  const input = await collect(opts({ replay: true }), deps(world));
  assert.ok(!input.limits.some((l) => l.includes('rebase')));
});

// Content rules (collector rows C1 to C5).
const CAP = 1048576;
const OLD_M = '1'.repeat(40);
const NEW_M = '2'.repeat(40);
const OLD_D = '3'.repeat(40);
const NEW_A = '4'.repeat(40);
const ZERO = '0'.repeat(40);
const OTHER = '5'.repeat(40);
const rawEntry = (meta, path) => `${meta}\0${path}\0`;
const manifestWithRules = (rules) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'hold', auto: ['**'] }, marker: 'Auto-Merged-By: test-runner' } },
  content_rules: rules,
});
const rulesBlobs = (rules) => {
  const text = manifestWithRules(rules);
  return { 'refs/agent-pipeline-kit/4242/trust:.agent-line/manifest.json': text, [`${SHAS.TRUST}:.agent-line/manifest.json`]: text };
};
const docsDiff = {
  diffRaw: [
    rawEntry(`:100644 100644 ${OLD_M} ${NEW_M} M`, 'docs/m.md'),
    rawEntry(`:000000 100644 ${ZERO} ${NEW_A} A`, 'docs/a.md'),
    rawEntry(`:100644 000000 ${OLD_D} ${ZERO} D`, 'docs/d.md'),
    rawEntry(`:100644 100644 ${OTHER} ${OTHER} M`, 'src/x.go'),
  ].join(''),
  numstat: '1\t1\tdocs/m.md\x001\t0\tdocs/a.md\x000\t1\tdocs/d.md\x001\t0\tsrc/x.go\0',
};
const lineRules = { hold_on_line_change: [{ glob: 'docs/**', pattern: '^Status:' }] };
const docsBlobs = { [OLD_M]: 'Status: a\n', [NEW_M]: 'Status: b\n', [OLD_D]: 'Status: d\n', [NEW_A]: 'Status: n\n', [OTHER]: 'code\n' };
const catFileCalls = (world) => gitCalls(world).filter((c) => c.args[2] === 'cat-file').map((c) => c.args.slice(3));
const contentReads = (world) => catFileCalls(world).filter((a) => a[0] === '-s' || (a[0] === 'blob' && /^[0-9a-f]{40}$/.test(a[1])));
const text = (side) => (side.bytes === null ? null : Buffer.from(side.bytes).toString('utf8'));

test('collect content C1: without targets no blob is read for content and contents is empty', async () => {
  for (const blobs of [{}, rulesBlobs({}), rulesBlobs({ hold_on_add_delete: ['docs/**'] }), rulesBlobs(lineRules)]) {
    const world = makeWorld({ blobs });
    const input = await collect(opts(), deps(world));
    assert.deepEqual(input.contents, {});
    assert.ok(!catFileCalls(world).some((a) => a[0] === '-s'));
    // The only blob reads are the checks for NUL bytes in head files.
    assert.deepEqual(catFileCalls(world).filter((a) => a[0] === 'blob' && /^[0-9a-f]{40}$/.test(a[1])).map((a) => a[1]), [SHAS.S_NEW, SHAS.S_NEW]);
  }
});

test('collect content C2: a target of status M, A and D gets the merge-base and head blobs, absent where missing', async () => {
  const world = makeWorld({ ...docsDiff, blobs: { ...rulesBlobs(lineRules), ...docsBlobs } });
  const input = await collect(opts(), deps(world));
  assert.deepEqual(Object.keys(input.contents), ['docs/m.md', 'docs/a.md', 'docs/d.md']);
  const { 'docs/m.md': m, 'docs/a.md': a, 'docs/d.md': d } = input.contents;
  assert.deepEqual([m.base.state, m.base.size, text(m.base)], ['present', 10, 'Status: a\n']);
  assert.deepEqual([m.head.state, m.head.size, text(m.head)], ['present', 10, 'Status: b\n']);
  assert.deepEqual(a.base, { state: 'absent' });
  assert.deepEqual([a.head.state, text(a.head)], ['present', 'Status: n\n']);
  assert.deepEqual([d.base.state, text(d.base)], ['present', 'Status: d\n']);
  assert.deepEqual(d.head, { state: 'absent' });
  // The size is read first, then the blob; an absent side reads nothing.
  const reads = contentReads(world).map((a2) => a2.join(' '));
  for (const sha of [OLD_M, NEW_M, OLD_D, NEW_A]) {
    assert.ok(reads.indexOf(`-s ${sha}`) !== -1 && reads.lastIndexOf(`blob ${sha}`) > reads.indexOf(`-s ${sha}`), sha);
  }
  assert.ok(!reads.some((r) => r.includes(ZERO)));
  // src/x.go matches no content rule: its blob is read only for the NUL check.
  assert.ok(!reads.includes(`-s ${OTHER}`));
  // The core can evaluate the collected input.
  assert.equal(evaluate(input).reasons.find((r) => r.code === 'rule-line-change').detail, 'docs/m.md: line-changed');
});

test('collect content C2: the mode and type exclusions of contentTargets apply', async () => {
  const world = makeWorld({
    blobs: { ...rulesBlobs(lineRules), [NEW_A]: 'regular file now\n' },
    diffRaw: [
      rawEntry(`:100644 100755 ${OLD_M} ${NEW_M} M`, 'docs/exec.md'),
      rawEntry(`:120000 100644 ${OLD_D} ${NEW_A} T`, 'docs/type.md'),
      rawEntry(`:000000 120000 ${ZERO} ${OTHER} A`, 'docs/link.md'),
    ].join(''),
    numstat: '1\t1\tdocs/exec.md\x001\t1\tdocs/type.md\x001\t0\tdocs/link.md\0',
  });
  const input = await collect(opts(), deps(world));
  assert.deepEqual(input.contents, {});
  // Only the head NUL check of the regular-file entry reads a blob, and nothing is sized.
  assert.deepEqual(contentReads(world), [['blob', NEW_A]]);
});

test('collect content C3: a blob over the cap is sized, not read, and gives bytes null', async () => {
  const big = 'x'.repeat(CAP + 1);
  const world = makeWorld({ ...docsDiff, blobs: { ...rulesBlobs(lineRules), ...docsBlobs, [OLD_M]: big } });
  const input = await collect(opts(), deps(world));
  assert.deepEqual(input.contents['docs/m.md'].base, { state: 'present', size: CAP + 1, bytes: null });
  assert.equal(input.contents['docs/m.md'].head.size, 10);
  const reads = contentReads(world).map((a) => a.join(' '));
  assert.ok(reads.includes(`-s ${OLD_M}`));
  assert.ok(!reads.includes(`blob ${OLD_M}`));
  assert.equal(evaluate(input).reasons.find((r) => r.code === 'rule-line-change').detail, 'docs/m.md: unreadable');
});

test('collect content C3: a blob of exactly the cap is read', async () => {
  const exact = 'x'.repeat(CAP);
  const world = makeWorld({ ...docsDiff, blobs: { ...rulesBlobs(lineRules), ...docsBlobs, [OLD_M]: exact } });
  const input = await collect(opts(), deps(world));
  assert.equal(input.contents['docs/m.md'].base.size, CAP);
  assert.equal(input.contents['docs/m.md'].base.bytes.length, CAP);
});

test('collect content C3: a size that disagrees with the blob read throws', async () => {
  const world = makeWorld({
    ...docsDiff,
    blobs: { ...rulesBlobs(lineRules), ...docsBlobs },
    runHook: async (cmd, args) => (cmd === 'git' && args.slice(2, 5).join(' ') === `cat-file -s ${NEW_M}`
      ? { stdout: Buffer.from('3\n'), stderr: Buffer.alloc(0), code: 0 } : null),
  });
  await assert.rejects(collect(opts(), deps(world)), /size/i);
});

test('collect content C3: an unexpected size output throws', async () => {
  for (const out of ['', 'abc\n', '-1\n', '1.5\n']) {
    const world = makeWorld({
      ...docsDiff,
      blobs: { ...rulesBlobs(lineRules), ...docsBlobs },
      runHook: async (cmd, args) => (cmd === 'git' && args.slice(2, 5).join(' ') === `cat-file -s ${OLD_M}`
        ? { stdout: Buffer.from(out), stderr: Buffer.alloc(0), code: 0 } : null),
    });
    await assert.rejects(collect(opts(), deps(world)), /size/i, JSON.stringify(out));
  }
});

test('collect content C3: a failing git read of a target blob throws', async () => {
  const world = makeWorld({ ...docsDiff, blobs: { ...rulesBlobs(lineRules), ...docsBlobs, [OLD_D]: undefined } });
  await assert.rejects(collect(opts(), deps(world)), /cat-file/);
});

test('collect content C4: blobs come from the merge base and the head, never the base tip or the working tree', async () => {
  const world = makeWorld({ ...docsDiff, blobs: { ...rulesBlobs(lineRules), ...docsBlobs } });
  await collect(opts(), deps(world));
  const wanted = new Set([OLD_M, NEW_M, OLD_D, NEW_A]);
  const objects = contentReads(world).map((a) => a[1]);
  assert.ok(objects.length > 0);
  for (const object of objects) assert.ok(wanted.has(object) || object === OTHER || object === SHAS.S_NEW, object);
  for (const sha of wanted) assert.ok(objects.includes(sha), sha);
  // No read names the base tip, a ref of the pull request or a path.
  for (const call of catFileCalls(world).filter((a) => !a[1].includes('.agent-line/'))) {
    for (const arg of call.slice(1)) {
      assert.ok(!arg.includes(SHAS.BASE) && !arg.includes('/base') && !arg.includes('/head') && !arg.includes('docs/'), arg);
    }
  }
  // The working tree is never read: the default readFile throws.
});

test('collect content C4: the diff objects are the merge-base side and the head side of the diff that was taken', async () => {
  const world = makeWorld({ ...docsDiff, blobs: { ...rulesBlobs(lineRules), ...docsBlobs } });
  await collect(opts(), deps(world));
  const diff = gitCalls(world).find((c) => c.args[2] === 'diff' && c.args.includes('--raw'));
  assert.deepEqual(diff.args.slice(-3), [SHAS.MB, SHAS.HEAD, '--']);
});

test('collect content C5: replay reads the same objects as live', async () => {
  const blobs = { ...rulesBlobs(lineRules), ...docsBlobs };
  const live = makeWorld({ ...docsDiff, blobs });
  const liveInput = await collect(opts(), deps(live));
  const replayed = makeWorld({ ...docsDiff, blobs, pr: mergedPr() });
  const replayInput = await collect(opts({ replay: true }), deps(replayed));
  const names = (world) => contentReads(world).map((a) => a.join(' ')).sort();
  assert.deepEqual(names(replayed), names(live));
  assert.deepEqual(replayInput.contents, liveInput.contents);
  assert.equal(evaluate(replayInput).reasons.find((r) => r.code === 'rule-line-change').detail, 'docs/m.md: line-changed');
});

test('collect content: a path named __proto__ is an ordinary key of contents', async () => {
  const world = makeWorld({
    blobs: { ...rulesBlobs({ hold_on_line_change: [{ glob: '**', pattern: 'x' }] }), [OLD_M]: 'x\n', [NEW_M]: 'y\n' },
    diffRaw: rawEntry(`:100644 100644 ${OLD_M} ${NEW_M} M`, '__proto__'),
    numstat: '1\t1\t__proto__\0',
  });
  const input = await collect(opts(), deps(world));
  assert.equal(Object.getPrototypeOf(input.contents), Object.prototype);
  assert.deepEqual(Object.keys(input.contents), ['__proto__']);
  assert.equal(Object.hasOwn(input.contents, '__proto__'), true);
});

test('collect content: an invalid manifest collects no contents', async () => {
  const world = makeWorld({ ...docsDiff, blobs: { ...docsBlobs, 'refs/agent-pipeline-kit/4242/trust:.agent-line/manifest.json': '{ nope' } });
  const input = await collect(opts(), deps(world));
  assert.deepEqual(input.contents, {});
  assert.equal(evaluate(input).verdict, 'blocked:manifest');
});

// `tend` and `pick` read the manifest of the default branch, pull request lists and, for `pick`, the queue at the base tip.
const queueOpts = { repo: 'owner/repo', repoDir: '/work/clone' };
const listed = (number, ref, extra = {}) => ({
  number, state: 'open', title: `feat: ${ref}`, head: { ref, repo: { full_name: 'owner/repo' } }, base: { ref: 'main' },
  created_at: '2026-11-10T10:00:00Z', merged_at: null, merge_commit_sha: null, ...extra,
});

test('collectTend: the manifest of the fetched default branch and the open pull requests, GET only', async () => {
  const world = makeWorld({ rest: { '/repos/owner/repo/pulls?state=open': [listed(3, 'claude/item-a')] } });
  const result = await collectTend(queueOpts, deps(world));
  assert.equal(JSON.parse(result.manifestText).lanes.runner.kind, 'queue');
  assert.deepEqual(result.pulls, [{
    number: 3, state: 'open', headRef: 'claude/item-a', headRepo: 'owner/repo', baseRef: 'main', title: 'feat: claude/item-a',
    createdAt: '2026-11-10T10:00:00Z', mergedAt: null, mergeCommit: null,
  }]);
  const fetch = gitCalls(world).find((c) => c.args[2] === 'fetch');
  assert.deepEqual(fetch.args.slice(2), ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/main:${world.ns}/trust`]);
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
});

test('collectTend: leaves no ref behind, also after a failed query', async () => {
  for (const rest of [{}, { '/repos/owner/repo/pulls?state=open': { not: 'a list' } }]) {
    const world = makeWorld({ rest });
    const run = collectTend(queueOpts, deps(world));
    if (Object.keys(rest).length === 0) await run; else await assert.rejects(run);
    const deleted = gitCalls(world).filter((c) => c.args[2] === 'update-ref').map((c) => c.args[4]);
    assert.ok(deleted.includes(`${world.ns}/trust`));
  }
});

const ITEM_SHA = '3'.repeat(40);
const KEEP_SHA = '4'.repeat(40);
const TIP = '5'.repeat(40);
const pickWorld = ({ rest, ...over } = {}) => makeWorld({
  lsTree: `100644 blob ${ITEM_SHA}\t.agent-line/queue/a.md\x00100644 blob ${KEEP_SHA}\t.agent-line/queue/.gitkeep\x00040000 tree ${KEEP_SHA}\t.agent-line/queue/old\0`,
  blobs: { [ITEM_SHA]: '---\nid: a\n---\n' },
  baseLog: `${SHAS.BASE} ${SHAS.MB}\nfeat: x (#2)\n\0${SHAS.MB}\nbase\n\0`,
  rest: {
    '/repos/owner/repo/pulls?state=all': [listed(2, 'claude/item-b', { state: 'closed', merged_at: '2026-11-11T00:00:00Z', merge_commit_sha: SHAS.BASE })],
    '/repos/owner/repo/branches': [{ name: 'main', commit: { sha: SHAS.BASE } }, { name: 'claude/item-b', commit: { sha: SHAS.HEAD } }, { name: 'claude/item-c', commit: { sha: TIP } }],
    [`/repos/owner/repo/commits/${TIP}`]: { sha: TIP, commit: { committer: { date: '2026-12-09T10:00:00Z' } } },
    ...rest,
  },
  ...over,
});

test('collectPick: the queue folder at the base tip, the lists, the claim dates and the base history, GET only', async () => {
  const world = pickWorld();
  const result = await collectPick(queueOpts, deps(world));
  assert.deepEqual(result.base, { ref: 'main', sha: SHAS.BASE });
  assert.deepEqual(result.entries, [
    { name: 'a.md', type: 'blob', text: '---\nid: a\n---\n' },
    { name: '.gitkeep', type: 'blob', text: null },
    { name: 'old', type: 'tree', text: null },
  ]);
  assert.deepEqual(result.branches.map((b) => b.name), ['main', 'claude/item-b', 'claude/item-c']);
  assert.deepEqual(result.pulls.map((p) => [p.number, p.mergeCommit]), [[2, SHAS.BASE]]);
  // Only the claim branch without a pull request has its date read.
  assert.deepEqual(result.claimDates, { 'claude/item-c': '2026-12-09T10:00:00Z' });
  assert.ok(!ghPaths(world).some((p) => p.includes(`/commits/${SHAS.HEAD}`)));
  assert.deepEqual(result.baseLog.map((c) => [c.sha, c.parents]), [[SHAS.BASE, [SHAS.MB]], [SHAS.MB, []]]);
  const git = gitCalls(world).map((c) => c.args.slice(2));
  assert.deepEqual(git.find((a) => a[0] === 'ls-tree'), ['ls-tree', '-z', '--full-tree', SHAS.BASE, '--', '.agent-line/queue/']);
  assert.deepEqual(git.find((a) => a[0] === 'log'), ['log', '-z', '--format=%H %P%n%B', `${world.ns}/base`, '--']);
  assert.deepEqual(git.filter((a) => a[0] === 'fetch').map((a) => a.slice(4)), [[`+refs/heads/main:${world.ns}/trust`], [`+refs/heads/main:${world.ns}/base`]]);
  // Only the item file is read; nothing is checked out.
  assert.deepEqual(git.filter((a) => a[0] === 'cat-file' && a[1] === 'blob' && !a[2].includes(':')).map((a) => a[2]), [ITEM_SHA]);
  for (const a of git) assert.ok(!['checkout', 'switch', 'merge', 'pull', 'reset', 'clone', 'worktree', 'push'].includes(a[0]), a[0]);
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
});

test('collectPick: one batch per queue, preserving byte boundaries, duplicate blobs and non-items', async () => {
  const lsTree = [['a.md', ITEM_SHA], ['b.txt', ITEM_SHA], ['c.md', TIP], ['d.md', ITEM_SHA]]
    .map(([name, id]) => `100644 blob ${id}\t.agent-line/queue/${name}\0`).join('');
  const text = '茶\n\0x';
  const world = pickWorld({ lsTree, blobs: { [ITEM_SHA]: text, [TIP]: '' } });
  const { entries } = await collectPick(queueOpts, deps(world));
  assert.deepEqual(entries.map((entry) => entry.text), [text, null, '', text]);
  const reads = gitCalls(world).filter(({ args }) => args[2] === 'cat-file' && !args[4]?.includes(':'));
  assert.deepEqual(reads.map((call) => call.options.input), [`${ITEM_SHA}\n${TIP}\n`]);
});

test('collectPick: a missing object or damaged batch fails closed, only buffer overflow retries per blob', async () => {
  const lsTree = `100644 blob ${ITEM_SHA}\t.agent-line/queue/a.md\x00100644 blob ${TIP}\t.agent-line/queue/b.md\0`;
  const collectBatch = (output) => collectPick(queueOpts, deps(pickWorld({
    lsTree, blobs: { [ITEM_SHA]: 'a', [TIP]: 'b' },
    runHook: (_, args) => {
      if (args[3] !== '--batch') return;
      if (output === null) throw new Error('overflow', { cause: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' } });
      return { code: 0, stdout: Buffer.from(output) };
    },
  })));
  const valid = `${ITEM_SHA} blob 1\na\n${TIP} blob 1\nb\n`;
  for (const bad of [`${ITEM_SHA} missing\n`, valid.replace(ITEM_SHA, TIP), valid.slice(0, -1), valid + 'x']) {
    await assert.rejects(collectBatch(bad), /git cat-file --batch/);
  }
  assert.deepEqual((await collectBatch(null)).entries.map((entry) => entry.text), ['a', 'b']);
});

test('collectPick: a shallow clone / the base is fetched with --unshallow into the same ref; a full clone / without it', async () => {
  for (const shallow of [true, false]) {
    const world = pickWorld({ shallow });
    await collectPick(queueOpts, deps(world));
    const base = gitCalls(world).map((c) => c.args.slice(2)).filter((a) => a[0] === 'fetch')[1];
    assert.deepEqual(base, ['fetch', '--no-tags', '--quiet', ...(shallow ? ['--unshallow'] : []), 'origin', `+refs/heads/main:${world.ns}/base`]);
  }
});

test('collectPick: leaves no ref behind, also after a failed query', async () => {
  for (const rest of [{}, { [`/repos/owner/repo/commits/${TIP}`]: { commit: {} } }]) {
    const world = pickWorld({ rest });
    const run = collectPick(queueOpts, deps(world));
    if (Object.keys(rest).length === 0) await run; else await assert.rejects(run, /committer date/);
    const deleted = gitCalls(world).filter((c) => c.args[2] === 'update-ref').map((c) => c.args[4]);
    assert.deepEqual(deleted.sort(), [`${world.ns}/base`, `${world.ns}/head`, `${world.ns}/trust`]);
  }
});

test('collectPick: a manifest whose lane is not a queue lane / only the manifest is read', async () => {
  const caller = JSON.stringify({
    schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
    lanes: { nightly: { kind: 'caller', base: 'main', auto_merge: true, tier: { default: 'hold', auto: ['**'] }, marker: 'Auto-Merged-By: n' } },
  });
  const world = pickWorld({ blobs: { [`${'refs/agent-pipeline-kit/4242'}/trust:.agent-line/manifest.json`]: caller } });
  assert.deepEqual(await collectPick(queueOpts, deps(world)), { manifestText: caller });
  assert.equal(gitCalls(world).filter((c) => c.args[2] === 'fetch').length, 1);
});

// The merge-queue route: two more REST reads, the issue timeline and the base's rules,
// only for a live pull request whose lane has "merge": "queue".
const queueManifestText = (lane = {}) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'hold', auto: ['**'] }, marker: 'Auto-Merged-By: test-runner', merge: 'queue', ...lane } },
});
const trustKey = 'refs/agent-pipeline-kit/4242/trust:.agent-line/manifest.json';
const BOT = { login: 'github-merge-queue[bot]', id: 118344674, type: 'Bot', node_id: 'BOT_x' };
const USER = { login: 'owner', id: 5, type: 'User' };
const SQUASH_RULES = [{ type: 'pull_request', parameters: {} }, { type: 'merge_queue', parameters: { merge_method: 'SQUASH', grouping_strategy: 'ALLGREEN' } }];
const queueWorld = ({ timeline = [], rules = SQUASH_RULES, repo = {}, pr = {} } = {}) => makeWorld({
  blobs: { [trustKey]: queueManifestText() },
  pr: { body: 'x\r\nAuto-Merged-By: test-runner', ...pr },
  rest: {
    '/repos/owner/repo': { default_branch: 'main', squash_merge_commit_title: 'PR_TITLE', squash_merge_commit_message: 'PR_BODY', ...repo },
    '/repos/owner/repo/issues/7/timeline': timeline,
    '/repos/owner/repo/rules/branches/main': rules,
  },
});
const ev = (event, created_at, actor) => ({ event, created_at, actor });

test('collect Q1: a queue-route lane reads the timeline and the base rules, GET only, and reuses the repository and the pull request', async () => {
  const world = queueWorld({ timeline: [
    { event: 'committed', sha: 'x' },
    ev('added_to_merge_queue', '2026-12-21T20:30:30Z', USER), ev('removed_from_merge_queue', '2026-12-21T20:31:24Z', BOT), { event: 'commented', created_at: '2026-12-21T20:32:00Z' },
  ] });
  const input = await collect(opts(), deps(world));
  assert.deepEqual(input.mergeQueue, {
    inQueue: false, addedAt: null, removal: { createdAt: '2026-12-21T20:31:24Z', actor: { id: 118344674, login: 'github-merge-queue[bot]', type: 'Bot' } },
    body: 'x\r\nAuto-Merged-By: test-runner', squashTitle: 'PR_TITLE', squashMessage: 'PR_BODY', mergeMethods: ['SQUASH'],
  });
  const paths = ghPaths(world);
  assert.equal(paths.filter((p) => p.startsWith('/repos/owner/repo/issues/7/timeline')).length, 1);
  assert.equal(paths.filter((p) => p.startsWith('/repos/owner/repo/rules/branches/main?')).length, 1);
  assert.equal(paths.filter((p) => p === '/repos/owner/repo').length, 1);
  assert.equal(paths.filter((p) => p === '/repos/owner/repo/pulls/7').length, 1);
  for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
});

test('collect Q2: the last queue event decides: added again after a removal is in the queue; never queued is no removal', async () => {
  const again = await collect(opts(), deps(queueWorld({ timeline: [
    ev('added_to_merge_queue', '2026-12-21T20:30:30Z', USER), ev('removed_from_merge_queue', '2026-12-21T20:31:24Z', BOT), ev('added_to_merge_queue', '2026-12-21T20:34:03Z', USER),
  ] })));
  assert.equal(again.mergeQueue.inQueue, true);
  assert.equal(again.mergeQueue.addedAt, '2026-12-21T20:34:03Z');
  assert.equal(again.mergeQueue.removal, null);
  const never = await collect(opts(), deps(queueWorld({ pr: { body: null } })));
  assert.equal(never.mergeQueue.inQueue, false);
  assert.equal(never.mergeQueue.removal, null);
  assert.equal(never.mergeQueue.body, null);
});

test('collect Q3: an unreadable time or actor of the removal is passed on as null; no merge_queue rule is no method', async () => {
  const input = await collect(opts(), deps(queueWorld({ timeline: [ev('removed_from_merge_queue', 7, { login: 5, id: 'x' })], rules: [], repo: { squash_merge_commit_title: undefined } })));
  assert.deepEqual(input.mergeQueue.removal, { createdAt: null, actor: { id: null, login: null, type: null } });
  assert.deepEqual(input.mergeQueue.mergeMethods, []);
  assert.equal(input.mergeQueue.squashTitle, null);
  const noActor = await collect(opts(), deps(queueWorld({ timeline: [ev('removed_from_merge_queue', '2026-12-21T20:31:24Z', null)] })));
  assert.equal(noActor.mergeQueue.removal.actor, null);
});

test('collect Q4: a lane without the field, a direct lane, a non-queue head and a replay make no queue read', async () => {
  const cases = [
    [{}, opts()],
    [{ blobs: { [trustKey]: queueManifestText({ merge: 'direct' }) } }, opts()],
    [{ blobs: { [trustKey]: queueManifestText() }, pr: { head: { sha: SHAS.HEAD, ref: 'feature/x', repo: { full_name: 'owner/repo' } } } }, opts()],
  ];
  for (const [over, options] of cases) {
    const world = makeWorld(over);
    const input = await collect(options, deps(world));
    assert.equal('mergeQueue' in input, false);
    assert.ok(!ghPaths(world).some((p) => p.includes('/timeline') || p.includes('/rules/')));
  }
  const replay = makeWorld({ blobs: { [trustKey]: queueManifestText(), [`${SHAS.TRUST}:.agent-line/manifest.json`]: queueManifestText() }, pr: mergedPr() });
  const input = await collect(opts({ replay: true }), deps(replay));
  assert.equal('mergeQueue' in input, false);
  assert.ok(!ghPaths(replay).some((p) => p.includes('/rules/')));
});

test('collect Q5: a failed queue read, a rule without a method or a body that is not text throws and leaves no ref', async () => {
  for (const [over, pattern] of [
    [{ rules: [{ type: 'merge_queue', parameters: {} }] }, /merge_queue rule without a merge method/],
    [{ pr: { body: 5 } }, /body/],
    [{ repo: { squash_merge_commit_message: 1 } }, /squash message/],
  ]) {
    const world = queueWorld(over);
    await assert.rejects(collect(opts(), deps(world)), pattern);
    assert.equal(gitCalls(world).filter((c) => c.args[2] === 'update-ref').length, 3);
  }
  const noRules = makeWorld({ blobs: { [trustKey]: queueManifestText() } });
  await assert.rejects(collect(opts(), deps(noRules)), /rules\/branches\/main/);
});
