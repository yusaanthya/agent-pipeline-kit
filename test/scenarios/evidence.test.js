// Behaviour scenarios of the `evidence` answer, entered through `main` with the fake world:
// `evaluate` reports it, and `merge` never takes it as permission.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../../src/cli.js';
import { SHAS } from '../support/fake-world.js';
import { codexCleanOn, evaluateArgv, gate, merge, queueManifest, REPO, trustManifestKey } from '../support/scenario.js';

const ZERO = '0'.repeat(40);
const head = (ref) => ({ head: { sha: SHAS.HEAD, ref, repo: { full_name: REPO } } });
const manifest = (lane) => ({ blobs: { [trustManifestKey]: queueManifest({ merge: 'direct', ...lane }) } });

test('evaluate: clean queue pull request / verdict merge / evidence passes; the earlier fields keep their place', async () => {
  const { code, result } = await gate();
  assert.equal(code, 0);
  assert.deepEqual(Object.keys(result), ['verdict', 'lane', 'headSha', 'reasons', 'merge', 'codex', 'limits', 'kit', 'evidence', 'baseIsAncestor']);
  assert.deepEqual(result.evidence, { pass: true, reasons: [] });
  assert.equal(result.baseIsAncestor, true);
});

test('evaluate: promotion pull request whose base is no ancestor / no lane / evidence passes, ancestry is apart, still exit 1', async () => {
  const { code, result } = await gate({ pr: head('preview'), ancestor: { [SHAS.BASE]: 1 } });
  assert.equal(code, 1);
  assert.equal(result.verdict, 'hold:owner');
  assert.deepEqual(result.reasons.map((r) => r.code), ['no-lane', 'floor', 'base-not-ancestor']);
  assert.deepEqual(result.evidence, { pass: true, reasons: [] });
  assert.equal(result.baseIsAncestor, false);
});

test('evaluate: a clean lane pull request with a stale review / verdict wait:codex / the evidence names it', async () => {
  const { result } = await gate({ rest: codexCleanOn('c'.repeat(40)) });
  assert.deepEqual(result.evidence, { pass: false, reasons: [{ verdict: 'wait:codex', code: 'stale-review' }] });
});

test('evaluate: the inputs cannot be collected / nothing is known / evidence does not pass, ancestry is null', async () => {
  const out = [];
  const code = await main(evaluateArgv, { collect: async () => { throw new Error('boom'); }, run: async () => { throw new Error('no git'); }, out: (l) => out.push(l) });
  const result = JSON.parse(out[0]);
  assert.equal(code, 1);
  assert.deepEqual(result.evidence, { pass: false, reasons: [{ verdict: 'blocked:input', code: 'collect-failed', detail: 'boom' }] });
  assert.equal(result.baseIsAncestor, null);
});

// Authority: `evaluate` reports passing evidence, and `merge` in the same world writes nothing.
for (const [name, over, codes] of [
  ['no lane: a branch outside the queue', { pr: head('feature/x') }, ['no-lane', 'floor']],
  ['no lane: a promotion branch', { pr: head('preview') }, ['no-lane', 'floor']],
  ['the lane does not merge on its own', manifest({ auto_merge: false }), ['auto-merge-off']],
  ['the queue item is for the owner', { blobs: { [`${SHAS.BASE}:.agent-line/queue/sim-1.md`]: '---\nmerge: owner\n---\n' } }, ['queue-merge-owner']],
  ['an owner-only path', { diffRaw: `:100644 100644 ${SHAS.S_OLD} ${SHAS.S_NEW} M\0.github/workflows/ci.yml\0`, numstat: '3\t1\t.github/workflows/ci.yml\0' }, ['floor']],
  ['a new file outside the lane allowlist', { ...manifest({ tier: { default: 'hold', auto: ['docs/**'] } }), diffRaw: `:000000 100644 ${ZERO} ${SHAS.S_NEW} A\0src/x.go\0`, numstat: '3\t0\tsrc/x.go\0' }, ['not-in-allowlist']],
]) {
  test(`merge: ${name} / the evidence passes / no authority, so nothing is written`, async () => {
    const seen = await gate(over);
    assert.deepEqual(seen.result.evidence, { pass: true, reasons: [] });
    const { code, result, puts, world } = await merge(over);
    assert.equal(code, 1);
    assert.equal(result.verdict, 'hold:owner');
    assert.deepEqual(result.reasons.map((r) => r.code), codes);
    assert.equal(result.merged, false);
    assert.equal(result.merge, null);
    assert.equal(puts.length, 0);
    for (const call of world.calls.filter((c) => c.cmd === 'gh')) assert.deepEqual(call.args.slice(0, 3), ['api', '--method', 'GET']);
  });
}
