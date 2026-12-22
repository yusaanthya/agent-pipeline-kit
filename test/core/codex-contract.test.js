// The Codex contract: recorded reviews of public pull requests, replayed against the one
// judgement that the gate, its evidence and `decide` share. Bodies keep only what the
// parser reads: markers, finding titles and the receipt text. `source` says where each is from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { judgeCodex } from '../../src/core/codex.js';
import { decide } from '../../src/core/review-decision.js';
import { evaluate, readEvidence } from '../../src/core/verdict.js';
import { baseline, BOT } from '../support/baseline.js';

const dir = new URL('../fixtures/codex/recorded/', import.meta.url);
const recorded = Object.fromEntries(readdirSync(dir).sort().map((file) => [file.replace(/\.json$/, ''), JSON.parse(readFileSync(new URL(file, dir), 'utf8'))]));
const PUBLIC = ['yusaanthya/agent-pipeline-kit', 'Yusa-Personal/quorum-election-simulator'];
const codexOf = ({ comments, reviewComments, reviews }) => ({ comments, reviewComments, reviews });

function gateInput(f) {
  const input = baseline();
  input.pr.headSha = f.headSha;
  input.codex = codexOf(f);
  return input;
}

function snapshot(f, codexClean) {
  const { headSha } = f;
  const baseSha = 'b'.repeat(40);
  return {
    schema: 1, repo: 'owner/project', number: 7, state: 'open', headSha, baseSha, baseRef: 'main',
    draft: false, mergeable: true, complete: true, files: ['src/file.js'], intent: 'merge',
    policy: { baseRef: 'main', ownerOnly: [], requiredChecks: ['check'], ...(codexClean === undefined ? {} : { codex_clean: codexClean }) },
    review: { headSha, baseSha, blockers: 0 }, approvals: 'satisfied', unresolvedThreads: 0,
    checks: [{ name: 'check', headSha, status: 'success' }], codex: codexOf(f),
  };
}

// verdict: the gate's; strict and noBlocking: decide's action without and with the stance.
const rows = {
  advisory: { verdict: 'merge', strict: 'fix', noBlocking: 'ready' },
  blocking: { verdict: 'fix:codex', strict: 'fix', noBlocking: 'fix' },
  'clean-after-fix': { verdict: 'merge', strict: 'ready', noBlocking: 'ready' },
  running: { verdict: 'wait:codex', strict: 'wait', noBlocking: 'wait' },
  stale: { verdict: 'wait:codex', strict: 'wait', noBlocking: 'wait' },
};

test('codex contract: every recording has a row, a public source and items of the bot only', () => {
  assert.deepEqual(Object.keys(recorded), Object.keys(rows).sort());
  for (const [name, f] of Object.entries(recorded)) {
    assert.ok(PUBLIC.includes(f.source.repo) && Number.isSafeInteger(f.source.pull), name);
    for (const item of [...f.comments, ...f.reviewComments, ...f.reviews]) assert.deepEqual(item.user, BOT, name);
  }
});

for (const [name, row] of Object.entries(rows)) {
  const f = recorded[name];
  test(`codex contract: recorded ${name} review / the gate, its evidence and decide read it / one answer`, () => {
    const { state } = judgeCodex({ headSha: f.headSha, codex: codexOf(f) });
    assert.deepEqual({ state: state.state, code: state.code }, f.expected);
    const input = gateInput(f);
    const verdict = evaluate(input);
    assert.equal(verdict.verdict, row.verdict);
    assert.deepEqual(readEvidence(input), { pass: row.verdict === 'merge', reasons: verdict.reasons });
    assert.equal(decide(snapshot(f)).action, row.strict);
    const lenient = decide(snapshot(f, 'no_blocking'));
    assert.equal(lenient.action, row.noBlocking);
    assert.deepEqual(lenient.reasons, verdict.reasons.map((r) => `codex-${r.code}`));
  });
}

test('judgeCodex: an advisory finding / the stance is unstated, null, no_blocking or unknown / strict, strict, no reason, refused', () => {
  const f = recorded.advisory;
  const judge = (extra) => judgeCodex({ headSha: f.headSha, codex: codexOf(f), ...extra }).reason;
  const strict = { verdict: 'fix:codex', code: 'finding-present' };
  assert.deepEqual(judge({}), strict);
  assert.deepEqual(judge({ clean: null }), strict);
  assert.equal(judge({ clean: 'no_blocking' }), null);
  assert.throws(() => judge({ clean: 'lenient' }), /unknown codex_clean/);
});
