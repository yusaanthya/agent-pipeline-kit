// Behaviour scenarios for the `merge` command, entered through `main` with the fake world.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../../src/cli.js';
import { SHAS } from '../support/fake-world.js';
import {
  codexCleanOn, enqueuedAnswer, MARKER, merge, mergeArgv, queueGraphql, queueManifest, queueStateAnswer, REPO, trustManifestKey,
} from '../support/scenario.js';

const MERGE_COMMIT = SHAS.MERGE_COMMIT;
const answer = (stdout, code = 0, stderr = '') => ({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), code });
const codes = (result) => result.reasons.map((r) => r.code);

// Criterion 1: the options.
for (const [name, extra] of [
  ['--lane', ['--lane', 'nightly']],
  ['--manifest', ['--manifest', '/tmp/m.json']],
  ['an unknown option', ['--force', 'x']],
  ['a positional argument', ['extra']],
]) {
  test(`merge: ${name} is given / the command takes no such option / usage error, nothing read or written`, async () => {
    const calls = [];
    const out = [];
    const err = [];
    const code = await main([...mergeArgv, ...extra], { run: async (...call) => { calls.push(call); return answer(''); }, out: (l) => out.push(l), err: (l) => err.push(l) });
    assert.equal(code, 2);
    assert.deepEqual(out, []);
    assert.match(err.join('\n'), /usage/i);
    assert.equal(calls.length, 0);
  });
}

for (const [name, argv] of [
  ['--repo', mergeArgv.filter((_, i) => i !== 1 && i !== 2)],
  ['--pr', mergeArgv.filter((_, i) => i !== 3 && i !== 4)],
  ['--repo-dir', mergeArgv.filter((_, i) => i !== 5 && i !== 6)],
  ['all options', ['merge']],
]) {
  test(`merge: ${name} missing / the command needs --repo, --pr and --repo-dir / usage error`, async () => {
    const err = [];
    const code = await main(argv, { run: async () => { throw new Error('nothing may run'); }, out: () => assert.fail('no output'), err: (l) => err.push(l) });
    assert.equal(code, 2);
    assert.match(err.join('\n'), /usage: agent-pipeline-gate evaluate[\s\S]*agent-pipeline-gate merge /);
  });
}

// Criterion 3: the merge.
test('merge: clean pull request, kit is the pinned commit / the write is made / one PUT with the verdict, then merged: true', async () => {
  const { code, result, puts, world } = await merge({ pr: { title: '@ add "x"' } });
  assert.equal(code, 0);
  assert.equal(puts.length, 1);
  const [{ args, options }] = puts;
  assert.deepEqual(args, ['api', '--method', 'PUT', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json',
    `/repos/${REPO}/pulls/7/merge`, '--input', '-']);
  assert.deepEqual(JSON.parse(options.input), {
    merge_method: 'squash', sha: SHAS.HEAD, commit_title: '@ add "x" (#7)', commit_message: 'Auto-Merged-By: test-runner',
  });
  assert.ok(!args.some((a) => a === '-f' || a === '-F' || a.includes('@ add')));
  assert.equal(result.verdict, 'merge');
  assert.deepEqual(result.merge, { method: 'squash', expectedHeadSha: SHAS.HEAD, commitMessage: 'Auto-Merged-By: test-runner' });
  assert.equal(result.merged, true);
  assert.equal(result.mergeCommit, MERGE_COMMIT);
  assert.equal(result.kit, SHAS.HEAD);
  assert.deepEqual(Object.keys(result), ['verdict', 'lane', 'headSha', 'reasons', 'merge', 'codex', 'limits', 'kit', 'merged', 'mergeCommit']);
  // The only write: every other GitHub call is a GET.
  for (const call of world.calls.filter((c) => c.cmd === 'gh' && !c.args.includes('PUT'))) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
});

// Criterion 4: no write on another verdict, or from another kit.
test('merge: another verdict / the command runs / no write, merged: false, exit 1', async () => {
  const { code, result, puts } = await merge({ pr: { draft: true } });
  assert.equal(code, 1);
  assert.equal(puts.length, 0);
  assert.equal(result.verdict, 'hold:owner');
  assert.equal(result.merged, false);
  assert.equal(result.kit, SHAS.HEAD);
  assert.equal(result.mergeCommit, undefined);
});

test('merge: verdict merge / the kit checkout is not the pinned commit, or cannot be read / no write, kit-mismatch, exit 1', async () => {
  for (const [refs, kit] of [[{ HEAD: 'b'.repeat(40) }, 'b'.repeat(40)], [{ HEAD: undefined }, 'unknown']]) {
    const { code, result, puts } = await merge({ refs });
    assert.equal(code, 1);
    assert.equal(puts.length, 0);
    assert.equal(result.verdict, 'merge');
    assert.equal(result.merged, false);
    assert.equal(result.kit, kit);
    assert.equal(result.reason, 'kit-mismatch');
    assert.match(result.detail, new RegExp(`${kit}.*${SHAS.HEAD}`));
    assert.equal(result.mergeCommit, undefined);
  }
});

test('merge: the kit differs but the verdict is another / the command runs / the verdict decides, no write', async () => {
  const { code, result, puts } = await merge({ refs: { HEAD: 'b'.repeat(40) }, pr: { draft: true } });
  assert.equal(code, 1);
  assert.equal(puts.length, 0);
  assert.equal(result.verdict, 'hold:owner');
  assert.equal(result.reason, undefined);
});

// Criterion 5: a failed write.
test('merge: the write fails / the head moved and GitHub answers 409 / merged: false with the detail, exit 1, no retry', async () => {
  const { code, result, puts } = await merge({ merge: answer('{"message":"Head branch was modified"}', 1, 'gh: Head branch was modified. Review and try the merge again. (HTTP 409)') });
  assert.equal(code, 1);
  assert.equal(puts.length, 1);
  assert.equal(result.verdict, 'merge');
  assert.equal(result.merged, false);
  assert.equal(result.reason, 'merge-failed');
  assert.match(result.detail, /HTTP 409/);
  assert.equal(result.mergeCommit, undefined);
});

test('merge: gh exits 0 / the answer lacks merged: true or a 40-character sha, or is not JSON / merged: false, exit 1, no retry', async () => {
  for (const stdout of [
    '{"merged":false,"message":"Pull Request is not mergeable","sha":"e"}',
    `{"merged":"true","sha":"${MERGE_COMMIT}"}`,
    '{"merged":true}',
    '{"merged":true,"sha":"abc123"}',
    `{"merged":true,"sha":"${'E'.repeat(40)}"}`,
    `{"merged":true,"sha":"${MERGE_COMMIT}0"}`,
    '[]',
    'null',
    '',
    'not json',
  ]) {
    const { code, result, puts } = await merge({ merge: answer(stdout) });
    assert.equal(code, 1, stdout);
    assert.equal(puts.length, 1, stdout);
    assert.equal(result.merged, false, stdout);
    assert.equal(result.reason, 'merge-failed', stdout);
    assert.equal(typeof result.detail, 'string', stdout);
    assert.equal(result.mergeCommit, undefined, stdout);
  }
});

test('merge: the write cannot start / gh is missing or times out / merged: false, exit 1', async () => {
  const world = await merge({ runHook: async (cmd, args) => { if (args.includes('PUT')) throw new Error('gh failed: timed out'); return null; } });
  assert.equal(world.code, 1);
  assert.equal(world.result.merged, false);
  assert.match(world.result.detail, /timed out/);
});

// Criterion 2: the verdict is the one `evaluate` gives.
test('merge: queue lane / the checks are missing / wait:ci, no write', async () => {
  const { code, result, puts } = await merge({ rest: { [`/repos/${REPO}/commits/${SHAS.HEAD}/check-runs?filter=all`]: { check_runs: [] } } });
  assert.equal(code, 1);
  assert.equal(puts.length, 0);
  assert.equal(result.verdict, 'wait:ci');
  assert.deepEqual(codes(result), ['check-missing']);
});

test('merge: evaluation cannot finish / the head moved after the API read / blocked:input, no write', async () => {
  const { code, result, puts } = await merge({ refs: { [`refs/agent-pipeline-kit/${process.pid}/head`]: 'd'.repeat(40) } });
  assert.equal(code, 1);
  assert.equal(puts.length, 0);
  assert.equal(result.verdict, 'blocked:input');
  assert.equal(result.merged, false);
});

test('merge: pull request targets another branch / the lane merges into main / hold:owner base-mismatch, no write', async () => {
  const { code, result, puts } = await merge({ pr: { base: { ref: 'preview' } } });
  assert.equal(code, 1);
  assert.equal(puts.length, 0);
  assert.equal(result.verdict, 'hold:owner');
  assert.ok(codes(result).includes('base-mismatch'));
});

test('merge: head is not a queue branch / the lane is a queue lane / hold:owner no-lane, no write', async () => {
  const { code, result, puts } = await merge({
    pr: { head: { sha: SHAS.HEAD, ref: 'routine/tidy', repo: { full_name: 'owner/repo' } } },
    diffRaw: `:100644 100644 ${SHAS.S_OLD} ${SHAS.S_NEW} M\0src/x.go\0`,
    numstat: '3\t1\tsrc/x.go\0',
  });
  assert.equal(code, 1);
  assert.equal(puts.length, 0);
  assert.equal(result.verdict, 'hold:owner');
  assert.deepEqual(codes(result), ['no-lane']);
});

test('merge: title starts with or contains an owner marker / no write', async () => {
  for (const title of ['[FAILED] x', 'fix: x [NEEDS-DECISION]']) {
    const { code, result, puts } = await merge({ pr: { title } });
    assert.equal(code, 1, title);
    assert.equal(puts.length, 0, title);
    assert.deepEqual(codes(result), ['title-marker'], title);
  }
});

test('merge: fix-round cap reached / a clean review, a failed check or an unreadable log / merged, hold, blocked', async () => {
  const manifest = JSON.stringify({
    schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
    lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'hold', auto: ['**'] }, marker: 'Auto-Merged-By: test-runner', max_fix_rounds: 2 } },
  });
  const firstParentLog = 'fix: a\n\nReview-fix-round: 1\n\nfix: b\n\nReview-fix-round: 2\n';
  const base = { blobs: { [trustManifestKey]: manifest }, firstParentLog };
  const allowed = await merge(base);
  assert.equal(allowed.code, 0);
  assert.equal(allowed.puts.length, 1);
  const failed = { id: 1, name: 'check', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure' };
  const capped = await merge({ ...base, rest: { [`/repos/${REPO}/commits/${SHAS.HEAD}/check-runs?filter=all`]: { check_runs: [failed] } } });
  assert.equal(capped.code, 1);
  assert.equal(capped.puts.length, 0);
  assert.equal(capped.result.reasons[0].code, 'fix-round-cap');
  assert.equal(capped.result.reasons[0].detail, '2 >= 2');
  const unreadable = await merge({ ...base, firstParentLogCode: 128 });
  assert.equal(unreadable.code, 1);
  assert.equal(unreadable.puts.length, 0);
  assert.equal(unreadable.result.reasons[0].code, 'collect-failed');
});

test('merge: the hold, wait, fix and blocked verdicts of the gate / the command runs / each exits 1 with no write', async () => {
  const failed = { id: 1, name: 'check', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure' };
  const cases = [
    [{ rest: { [`/repos/${REPO}/commits/${SHAS.HEAD}/check-runs?filter=all`]: { check_runs: [failed] } } }, 'fix:ci'],
    [{ rest: codexCleanOn('c'.repeat(40)) }, 'wait:codex'],
    [{ pr: { head: { sha: SHAS.HEAD, ref: 'claude/item-sim-1', repo: { full_name: 'other/repo' } } } }, 'hold:owner'],
    [{ rest: { [`/repos/${REPO}/issues?labels=pipeline-halt&state=open`]: [{ number: 3, created_at: '2026-11-01T00:00:00Z', closed_at: null }] } }, 'wait:halt'],
    [{ pr: { mergeable: false } }, 'blocked:not-mergeable'],
    [{ pr: { state: 'closed' } }, 'blocked:not-open'],
    [{ blobs: { [trustManifestKey]: 'not json' } }, 'blocked:manifest'],
    [{ rest: { [`/repos/${REPO}/pulls/7`]: null } }, 'blocked:input'],
  ];
  for (const [over, verdict] of cases) {
    const { code, result, puts } = await merge(over);
    assert.equal(code, 1, verdict);
    assert.equal(puts.length, 0, verdict);
    assert.equal(result.verdict, verdict);
    assert.equal(result.merged, false);
  }
});

// The merge-queue route: a lane with "merge": "queue" enqueues instead of merging.
const graphqlOf = (world) => world.calls.filter((c) => c.cmd === 'gh' && c.args.includes('graphql')).map((c) => JSON.parse(c.options.input));
const enqueuesOf = (world) => graphqlOf(world).filter((body) => body.query.startsWith('mutation'));
const viaQueue = (over = {}) => merge({ blobs: { [trustManifestKey]: queueManifest() }, graphql: queueGraphql(), ...over });

test('merge, queue route: clean pull request with the marker in the body / one enqueue at the evaluated head / queued: true, exit 0, no PUT', async () => {
  const { code, result, puts, world } = await viaQueue();
  assert.equal(code, 0);
  assert.equal(puts.length, 0);
  const enqueues = enqueuesOf(world);
  assert.equal(enqueues.length, 1);
  assert.deepEqual(enqueues[0].variables, { pullRequestId: 'PR_node7', expectedHeadOid: SHAS.HEAD });
  assert.equal(result.verdict, 'merge');
  assert.deepEqual(result.merge, { route: 'queue', expectedHeadSha: SHAS.HEAD, marker: MARKER });
  assert.equal(result.merged, false);
  assert.equal(result.queued, true);
  assert.equal(result.reason, undefined);
  assert.deepEqual(Object.keys(result), ['verdict', 'lane', 'headSha', 'reasons', 'merge', 'codex', 'limits', 'kit', 'merged', 'queued']);
  // Besides the enqueue, the only POST is the GraphQL read of the queue state.
  assert.equal(graphqlOf(world).length, 2);
  for (const call of world.calls.filter((c) => c.cmd === 'gh' && !c.args.includes('graphql'))) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
});

test('merge, queue route: the marker line ends in a carriage return / it counts / queued', async () => {
  const state = () => queueStateAnswer({ pull: { body: `Does x.\r\n\r\n${MARKER}\r\n` } });
  const { code, result } = await viaQueue({ graphql: queueGraphql({ state }) });
  assert.equal(code, 0);
  assert.equal(result.queued, true);
});

test('merge, queue route: no body line equals the marker / no write, marker-missing, exit 1', async () => {
  for (const body of [null, '', 'Does x.', `x ${MARKER}`, `${MARKER} extra`, ` ${MARKER}`, 'Auto-Merged-By: someone-else', MARKER.toLowerCase()]) {
    const { code, result, world, puts } = await viaQueue({ graphql: queueGraphql({ state: () => queueStateAnswer({ pull: { body } }) }) });
    assert.equal(code, 1, String(body));
    assert.equal(puts.length, 0);
    assert.equal(enqueuesOf(world).length, 0, String(body));
    assert.equal(result.verdict, 'merge');
    assert.equal(result.merged, false);
    assert.equal(result.queued, undefined);
    assert.equal(result.reason, 'marker-missing');
    assert.match(result.detail, /Auto-Merged-By: test-runner/);
  }
});

test('merge, queue route: the squash settings or the queue method are not PR_TITLE, PR_BODY and SQUASH / no write, squash-settings, exit 1', async () => {
  for (const repository of [
    { squashMergeCommitTitle: 'COMMIT_OR_PR_TITLE' }, { squashMergeCommitMessage: 'COMMIT_MESSAGES' }, { squashMergeCommitMessage: 'BLANK' },
    { mergeQueue: { configuration: { mergeMethod: 'MERGE' } } }, { mergeQueue: null }, { squashMergeCommitTitle: null },
  ]) {
    const { code, result, world } = await viaQueue({ graphql: queueGraphql({ state: () => queueStateAnswer({ repository }) }) });
    assert.equal(code, 1, JSON.stringify(repository));
    assert.equal(enqueuesOf(world).length, 0);
    assert.equal(result.merged, false);
    assert.equal(result.reason, 'squash-settings', JSON.stringify(repository));
  }
});

test('merge, queue route: the marker is missing and the settings are wrong / the marker is reported first', async () => {
  const state = () => queueStateAnswer({ pull: { body: null }, repository: { squashMergeCommitMessage: 'BLANK' } });
  const { result } = await viaQueue({ graphql: queueGraphql({ state }) });
  assert.equal(result.reason, 'marker-missing');
});

test('merge, queue route: GitHub refuses the enqueue / merge-failed with its message, exit 1, no retry', async () => {
  const enqueue = () => ({ stdout: Buffer.from('{"errors":[]}'), stderr: Buffer.from('gh: expected head oid does not match the current head oid'), code: 1 });
  const { code, result, world } = await viaQueue({ graphql: queueGraphql({ enqueue }) });
  assert.equal(code, 1);
  assert.equal(enqueuesOf(world).length, 1);
  assert.equal(result.merged, false);
  assert.equal(result.queued, undefined);
  assert.equal(result.reason, 'merge-failed');
  assert.match(result.detail, /expected head oid does not match the current head oid/);
});

test('merge, queue route: gh exits 0 without a queue entry, or the transport cannot start / merge-failed, exit 1', async () => {
  for (const stdout of ['{"data":{"enqueuePullRequest":{"mergeQueueEntry":null}}}', '{"data":null,"errors":[{"message":"x"}]}', '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{}}},"errors":[]}', 'null', '[]', 'not json']) {
    const enqueue = () => ({ stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), code: 0 });
    const { code, result, world } = await viaQueue({ graphql: queueGraphql({ enqueue }) });
    assert.equal(code, 1, stdout);
    assert.equal(enqueuesOf(world).length, 1, stdout);
    assert.equal(result.reason, 'merge-failed', stdout);
    assert.equal(typeof result.detail, 'string');
  }
  const thrown = await viaQueue({ graphql: queueGraphql({ enqueue: () => { throw new Error('gh failed: timed out'); } }) });
  assert.equal(thrown.code, 1);
  assert.equal(thrown.result.reason, 'merge-failed');
  assert.match(thrown.result.detail, /timed out/);
});

test('merge, queue route: in the queue already, or removed for failed checks / no write, the verdict says why', async () => {
  const inQueue = () => queueStateAnswer({ pull: { isInMergeQueue: true, mergeQueueEntry: { state: 'AWAITING_CHECKS' } } });
  const failed = () => queueStateAnswer({ pull: { timelineItems: { nodes: [{ createdAt: '2026-12-21T20:31:24Z', reason: 'failed_checks' }] } } });
  for (const [state, verdict, code] of [[inQueue, 'wait:queue', 'in-merge-queue'], [failed, 'hold:owner', 'queue-failed']]) {
    const { code: exit, result, world } = await viaQueue({ graphql: queueGraphql({ state, enqueue: () => assert.fail('no enqueue') }) });
    assert.equal(exit, 1);
    assert.equal(enqueuesOf(world).length, 0);
    assert.equal(result.verdict, verdict);
    assert.deepEqual(codes(result), [code]);
  }
});

test('merge, queue route: the kit is not the pinned commit / no write, kit-mismatch before the marker is read', async () => {
  const { code, result, world } = await viaQueue({ refs: { HEAD: 'b'.repeat(40) }, graphql: queueGraphql({ state: () => queueStateAnswer({ pull: { body: null } }) }) });
  assert.equal(code, 1);
  assert.equal(enqueuesOf(world).length, 0);
  assert.equal(result.reason, 'kit-mismatch');
});

test('merge, queue route: the head is behind the base / the queue builds it on the base / queued', async () => {
  const { code, result } = await viaQueue({ ancestor: { [SHAS.BASE]: 1 } });
  assert.equal(code, 0);
  assert.equal(result.queued, true);
});

test('merge, direct lane: "merge": "direct" / the same PUT and no GraphQL call', async () => {
  const direct = JSON.stringify({ ...JSON.parse(queueManifest()), lanes: { runner: { ...JSON.parse(queueManifest()).lanes.runner, merge: 'direct' } } });
  const { code, result, puts, world } = await merge({ blobs: { [trustManifestKey]: direct }, graphql: () => assert.fail('no GraphQL call') });
  assert.equal(code, 0);
  assert.equal(puts.length, 1);
  assert.equal(graphqlOf(world).length, 0);
  assert.deepEqual(result.merge, { method: 'squash', expectedHeadSha: SHAS.HEAD, commitMessage: MARKER });
  assert.equal(result.merged, true);
});
