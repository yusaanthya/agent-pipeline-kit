// Batch tests against real git: a temporary clone with a local bare repository
// as `origin` (no network). `git` goes to the real `run`; `gh` is answered from
// the state of this file, and its merge write lands a squash commit on origin
// as GitHub would. The tests run in order and share the repository.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from '../../src/cli.js';
import { run as realRun } from '../../src/collect/proc.js';
import { checkRun, codexSummary } from '../support/baseline.js';

const REPO = 'owner/repo';
const identity = {
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};

let saved;
let root;
let work;
let origin;
let kitDir;
let kit;
let manifestFile;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sh = (...args) => git(work, ...args);
const put = (path, text) => {
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), text);
};
const commit = (message) => {
  sh('add', '-A');
  sh('commit', '-q', '-m', message);
  return sh('rev-parse', 'HEAD');
};
const baseTip = () => git(origin, 'rev-parse', 'refs/heads/main');
const success = () => [checkRun({ name: 'test' })];
const failure = () => [checkRun({ name: 'test', conclusion: 'failure' })];

// What GitHub would answer: pull requests by number, check runs by commit, merge writes.
const pulls = new Map();
const checks = new Map();
const puts = [];
// A commit whose fetch fails, as a lost connection would make it.
let unreachable = null;

const manifest = () => JSON.stringify({
  schema: 1, kit, checks: ['test'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: {
    runner: {
      kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'auto', strong_review: [] },
      max_changed_lines: null, max_batch: 4, marker: 'Auto-Merged-By: test-runner',
    },
  },
});

// Opens a queue pull request whose branch forks from `from` and changes one file.
function openPull(number, id, path, text, from, createdAt) {
  sh('checkout', '-q', '-B', `claude/item-${id}`, from);
  put(path, text);
  const head = commit(`feat: ${id}`);
  sh('push', '-q', '-f', 'origin', `claude/item-${id}`, `claude/item-${id}:refs/pull/${number}/head`);
  pulls.set(number, {
    number, state: 'open', merged: false, draft: false, title: `feat: ${id}`, mergeable: true,
    head: { sha: head, ref: `claude/item-${id}`, repo: { full_name: REPO } }, base: { ref: 'main' },
    created_at: createdAt, merged_at: null, merge_commit_sha: null,
  });
  checks.set(head, success());
  return head;
}

// A commit pushed straight to the base, as an owner merge would be.
function advanceBase(path, text, message = 'chore: owner change') {
  sh('checkout', '-q', '-B', 'main', baseTip());
  put(path, text);
  const tip = commit(message);
  sh('push', '-q', 'origin', 'main');
  return tip;
}

// The squash merge GitHub makes: the clean merge of the head into the base tip, as one commit on the base.
function land(number, body) {
  const pull = pulls.get(number);
  sh('fetch', '-q', 'origin', 'main');
  const base = baseTip();
  const tree = sh('merge-tree', '--write-tree', base, pull.head.sha);
  const squash = sh('commit-tree', tree, '-p', base, '-m', `${body.commit_title}\n\n${body.commit_message}`);
  sh('push', '-q', 'origin', `${squash}:refs/heads/main`);
  Object.assign(pull, { state: 'closed', merged: true, merged_at: '2026-11-10T12:00:00Z', merge_commit_sha: squash });
  return squash;
}

async function run(cmd, args, options) {
  if (cmd === 'git' && unreachable !== null && args.includes('fetch') && args.some((a) => a.startsWith(`+${unreachable}:`))) {
    return { stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: unable to access origin'), code: 128 };
  }
  if (cmd === 'git') return realRun(cmd, args, options);
  const reply = (body, code = 0) => ({ stdout: Buffer.from(JSON.stringify(body)), stderr: Buffer.from(code === 0 ? '' : 'HTTP 404'), code });
  if (args.includes('PUT')) {
    const number = Number(/\/pulls\/(\d+)\/merge$/.exec(args.find((a) => a.startsWith('/repos/')))[1]);
    const body = JSON.parse(options.input);
    puts.push({ number, body });
    return reply({ merged: true, sha: land(number, body) });
  }
  const path = args[args.length - 1].replace(/[?&]per_page=100&page=1$/, '');
  const at = (pattern) => pattern.exec(path);
  let m;
  if (path === `/repos/${REPO}`) return reply({ default_branch: 'main' });
  if (path === `/repos/${REPO}/pulls?state=open`) return reply([...pulls.values()].filter((p) => p.state === 'open'));
  if ((m = at(/\/pulls\/(\d+)$/))) return pulls.has(Number(m[1])) ? reply(pulls.get(Number(m[1]))) : reply({}, 1);
  if ((m = at(/\/commits\/([0-9a-f]{40})\/check-runs\?filter=all$/))) return reply({ check_runs: checks.get(m[1]) ?? [] });
  if ((m = at(/\/issues\/(\d+)\/comments$/))) return reply([codexSummary({ commit_sha: pulls.get(Number(m[1])).head.sha })]);
  if (at(/\/pulls\/\d+\/(comments|reviews)$/) || at(/\/issues\/\d+\/timeline$/) || at(/\/issues\?labels=pipeline-halt&state=(open|all)$/)) return reply([]);
  if ((m = at(/\/git\/matching-refs\/heads\/(.+)$/))) {
    const lines = git(origin, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/').split('\n').filter(Boolean);
    return reply(lines.map((line) => line.split(' ')).filter(([ref]) => ref.startsWith(`refs/heads/${m[1]}`)).map(([ref, sha]) => ({ ref, object: { sha } })));
  }
  assert.fail(`no canned reply for ${path}`);
}

// Runs a kit command and returns the exit code and the printed JSON.
async function cli(command, extra = [], stdin, cliDir = kitDir) {
  const out = [];
  const err = [];
  const argv = command === 'hook' ? ['hook', '--repo-dir', work] : [command, '--repo', REPO, '--repo-dir', work, ...extra];
  const code = await main(argv, { run, cliDir, stdin: async () => stdin, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, result: out.length === 1 ? JSON.parse(out[0]) : null, err };
}
const evaluate = (number) => cli('evaluate', ['--pr', String(number)]);
const codes = (result) => result.reasons.map((r) => r.code);
const batchBranches = () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/claude/batch-*').split('\n').filter(Boolean);

before(() => {
  saved = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('GIT_')));
  for (const k of Object.keys(saved)) delete process.env[k];
  Object.assign(process.env, identity);
  root = mkdtempSync(join(tmpdir(), 'kit-batch-'));
  // The kit checkout the manifest pins.
  kitDir = join(root, 'kit');
  mkdirSync(kitDir);
  git(kitDir, 'init', '-q', '-b', 'main');
  git(kitDir, 'commit', '-q', '--allow-empty', '-m', 'kit');
  kit = git(kitDir, 'rev-parse', 'HEAD');
  origin = join(root, 'origin.git');
  mkdirSync(origin);
  git(origin, 'init', '--bare', '-q', '-b', 'main');
  // GitHub serves any commit by its SHA.
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  work = join(root, 'work');
  mkdirSync(work);
  sh('init', '-q', '-b', 'main');
  sh('remote', 'add', 'origin', origin);
  put('.agent-line/manifest.json', manifest());
  for (const id of ['a', 'b', 'c', 'd', 'e']) put(`.agent-line/queue/${id}.md`, '---\nmerge: runner\n---\n');
  for (const name of ['a', 'b', 'd', 'e']) put(`docs/${name}.md`, `${name}\n`);
  commit('base');
  sh('push', '-q', 'origin', 'main');
  manifestFile = join(root, 'manifest.json');
  writeFileSync(manifestFile, manifest());
});

after(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

let fork;
let base1;
let batch1;

test('batch: three queue pull requests behind the base, the third conflicts with the first / tend asks for a batch of all three', async () => {
  fork = baseTip();
  openPull(11, 'a', 'docs/a.md', 'a from item a\n', fork, '2026-11-01T00:00:00Z');
  openPull(12, 'b', 'docs/b.md', 'b from item b\n', fork, '2026-11-02T00:00:00Z');
  openPull(13, 'c', 'docs/a.md', 'a from item c\n', fork, '2026-11-03T00:00:00Z');
  base1 = advanceBase('docs/owner.md', 'owner\n');
  const { code, result } = await cli('tend');
  assert.equal(code, 0);
  assert.equal(result.action, 'batch');
  assert.deepEqual(result.pulls.map((p) => p.pr), [11, 12, 13]);
  assert.deepEqual(result.skipped, []);
  const one = await evaluate(11);
  assert.equal(one.result.verdict, 'test:batch');
  assert.deepEqual(codes(one.result), ['batch-needed']);
});

test('batch: the kit checkout is not the commit the manifest pins / refused with kit-mismatch, nothing pushed', async () => {
  // The consumer clone stands for a kit checkout at some other commit.
  const { code, result } = await cli('batch', [], undefined, work);
  assert.equal(code, 1);
  assert.equal(result.created, false);
  assert.equal(result.reason, 'kit-mismatch');
  assert.deepEqual(batchBranches(), []);
});

test('batch: the batch command / pushes one new branch with the two heads that merge cleanly, in order, and leaves the conflicting one out', async () => {
  // An uncommitted file and a staged one: the command must leave the checkout as it is.
  put('docs/untracked.md', 'left alone\n');
  put('docs/staged.md', 'left alone\n');
  sh('add', 'docs/staged.md');
  const checkout = () => [sh('rev-parse', 'HEAD'), sh('symbolic-ref', 'HEAD'), sh('status', '--porcelain'), sh('write-tree')];
  const before = checkout();
  const { code, result } = await cli('batch');
  assert.deepEqual(checkout(), before);
  sh('rm', '-q', '--cached', 'docs/staged.md');
  rmSync(join(work, 'docs/staged.md'));
  rmSync(join(work, 'docs/untracked.md'));
  assert.equal(code, 0);
  assert.equal(result.created, true);
  assert.equal(result.branch, `claude/batch-${base1}-1`);
  assert.equal(result.baseSha, base1);
  assert.deepEqual(result.pulls, [{ pr: 11, headSha: pulls.get(11).head.sha }, { pr: 12, headSha: pulls.get(12).head.sha }]);
  assert.deepEqual(result.conflicts, [13]);
  assert.equal(result.kit, kit);
  batch1 = result.commit;
  assert.deepEqual(batchBranches(), [result.branch]);
  assert.equal(git(origin, 'rev-parse', `refs/heads/${result.branch}`), batch1);
  // The base tip, then one merge commit per head; the test commit holds both changes and the owner's.
  assert.equal(git(origin, 'rev-parse', `${batch1}~2`), base1);
  assert.equal(git(origin, 'rev-parse', `${batch1}^2`), pulls.get(12).head.sha);
  assert.equal(git(origin, 'rev-parse', `${batch1}~1^2`), pulls.get(11).head.sha);
  assert.equal(git(origin, 'show', `${batch1}:docs/a.md`), 'a from item a');
  assert.equal(git(origin, 'show', `${batch1}:docs/b.md`), 'b from item b');
  assert.equal(git(origin, 'show', `${batch1}:docs/owner.md`), 'owner');
  // Nothing was checked out, and no private ref is left.
  assert.equal(sh('for-each-ref', 'refs/agent-pipeline-kit'), '');
});

test('batch: the batch has no check result yet / its pull requests wait, tend asks for nothing, and a second batch is refused', async () => {
  const first = await evaluate(11);
  assert.equal(first.result.verdict, 'wait:batch');
  assert.deepEqual(first.result.reasons, [{ verdict: 'wait:batch', code: 'batch-pending', detail: batch1 }]);
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'none');
  assert.deepEqual(tended.result.skipped.map((s) => [s.pr, s.verdict]), [[11, 'wait:batch'], [12, 'wait:batch'], [13, 'test:batch']]);
  const again = await cli('batch');
  assert.equal(again.code, 1);
  assert.equal(again.result.created, false);
  assert.equal(again.result.reason, 'nothing-to-test');
  assert.equal(batchBranches().length, 1);
});

test('batch: the required check passed on the batch / the first pull request merges with the batch named, the second waits its turn', async () => {
  checks.set(batch1, success());
  const first = await evaluate(11);
  assert.equal(first.code, 0);
  assert.equal(first.result.verdict, 'merge');
  assert.deepEqual(first.result.merge, {
    method: 'squash', expectedHeadSha: pulls.get(11).head.sha, commitMessage: 'Auto-Merged-By: test-runner', batch: batch1,
  });
  const second = await evaluate(12);
  assert.equal(second.result.verdict, 'wait:batch');
  assert.deepEqual(codes(second.result), ['batch-order']);
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'merge');
  assert.equal(tended.result.pr, 11);
});

test('batch: the hook / a merge call without the batch line is blocked, with it it passes', async () => {
  const call = (message) => JSON.stringify({
    tool_name: 'mcp__github__merge_pull_request',
    tool_input: { owner: 'owner', repo: 'repo', pullNumber: 11, merge_method: 'squash', expectedHeadSha: pulls.get(11).head.sha, commit_message: message },
  });
  const without = await cli('hook', [], call('Auto-Merged-By: test-runner'));
  assert.equal(without.code, 2);
  assert.match(without.err.join('\n'), new RegExp(`Batch-Tested: ${batch1}`));
  const withLine = await cli('hook', [], call(`Auto-Merged-By: test-runner\nBatch-Tested: ${batch1}`));
  assert.equal(withLine.code, 0);
});

test('batch: merge the first pull request / the squash commit names the batch; then the second is next and the conflicting one needs an update', async () => {
  const merged = await cli('merge', ['--pr', '11']);
  assert.equal(merged.code, 0);
  assert.equal(merged.result.merged, true);
  assert.equal(puts.at(-1).body.commit_message, `Auto-Merged-By: test-runner\nBatch-Tested: ${batch1}`);
  assert.equal(puts.at(-1).body.sha, pulls.get(11).head.sha);
  // The batch the base tip now names cannot be fetched for a moment: a failed query, not a missing batch.
  unreachable = batch1;
  const cut = await evaluate(12);
  assert.equal(cut.result.verdict, 'blocked:input');
  assert.deepEqual(codes(cut.result), ['collect-failed']);
  const cutTend = await cli('tend');
  assert.equal(cutTend.code, 1);
  assert.equal(cutTend.result.error, 'collect-failed');
  assert.equal(cutTend.result.action, undefined);
  unreachable = null;
  // GitHub now reports the conflict of the third pull request with the new base.
  pulls.get(13).mergeable = false;
  const second = await evaluate(12);
  assert.equal(second.result.verdict, 'merge');
  assert.equal(second.result.merge.batch, batch1);
  const third = await evaluate(13);
  assert.equal(third.result.verdict, 'update:base');
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'merge');
  assert.equal(tended.result.pr, 12);
  const last = await cli('merge', ['--pr', '12']);
  assert.equal(last.result.merged, true);
  // The base now holds exactly what the batch tested.
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main^{tree}'), git(origin, 'rev-parse', `${batch1}^{tree}`));
  const after2 = await cli('tend');
  assert.equal(after2.result.action, 'update');
  assert.equal(after2.result.pr, 13);
});

test('batch: replay of both merged pull requests / the batch the merge commit names is the evidence / merge', async () => {
  for (const number of [11, 12]) {
    const { code, result } = await cli('replay', ['--pr', String(number), '--manifest', manifestFile]);
    assert.equal(result.verdict, 'merge', JSON.stringify(result.reasons));
    assert.equal(code, 0);
    assert.equal(result.merge.batch, batch1);
  }
});

test('batch: replay of a merge that names a batch but landed another tree / blocked', async () => {
  const pull = pulls.get(12);
  const real = pull.merge_commit_sha;
  // The same message on a commit whose tree is the base's: not what the batch held after this head.
  const forged = sh('commit-tree', `${real}^1^{tree}`, '-p', `${real}^1`, '-m', sh('log', '-1', '--format=%B', real));
  sh('push', '-q', '-f', 'origin', `${forged}:refs/heads/forged-history`);
  sh('checkout', '-q', '-B', 'forged-main', forged);
  pull.merge_commit_sha = forged;
  pull.base = { ref: 'forged-history' };
  try {
    const { result } = await cli('replay', ['--pr', '12', '--manifest', manifestFile]);
    assert.notEqual(result.verdict, 'merge');
    assert.ok(codes(result).includes('batch-tree-mismatch'), JSON.stringify(result.reasons));
  } finally {
    pull.merge_commit_sha = real;
    pull.base = { ref: 'main' };
  }
});

let base2;
let batch2;

test('batch: a batch of two fails its check / both need a smaller batch, and the next batch holds the first alone', async () => {
  pulls.get(13).state = 'closed';
  const from = baseTip();
  openPull(21, 'd', 'docs/d.md', 'd from item d\n', from, '2026-11-04T00:00:00Z');
  openPull(22, 'e', 'docs/e.md', 'e from item e\n', from, '2026-11-05T00:00:00Z');
  base2 = advanceBase('docs/owner.md', 'owner again\n');
  const built = await cli('batch');
  assert.equal(built.result.created, true);
  assert.equal(built.result.branch, `claude/batch-${base2}-1`);
  assert.deepEqual(built.result.pulls.map((p) => p.pr), [21, 22]);
  batch2 = built.result.commit;
  checks.set(batch2, failure());
  for (const number of [21, 22]) {
    const { result } = await evaluate(number);
    assert.equal(result.verdict, 'test:batch');
    assert.deepEqual(result.reasons, [{ verdict: 'test:batch', code: 'batch-failed', detail: batch2 }]);
  }
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'batch');
  const smaller = await cli('batch');
  assert.equal(smaller.result.created, true);
  assert.equal(smaller.result.branch, `claude/batch-${base2}-2`);
  assert.deepEqual(smaller.result.pulls.map((p) => p.pr), [21]);
  checks.set(smaller.result.commit, failure());
  const culprit = await evaluate(21);
  assert.equal(culprit.result.verdict, 'fix:ci');
  assert.deepEqual(culprit.result.reasons, [{ verdict: 'fix:ci', code: 'batch-check-failed', detail: `test on ${smaller.result.commit}` }]);
  const other = await evaluate(22);
  assert.equal(other.result.verdict, 'test:batch');
});

test('batch: the pull request that failed alone is fixed first / then the other gets its own batch and merges on it', async () => {
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'fix');
  assert.equal(tended.result.pr, 21);
  const refused = await cli('batch');
  assert.equal(refused.code, 1);
  assert.equal(refused.result.reason, 'tend-first');
  // The owner parks the failing one; the other is no longer behind it.
  pulls.get(21).draft = true;
  const alone = await cli('batch');
  assert.equal(alone.result.created, true);
  assert.equal(alone.result.branch, `claude/batch-${base2}-3`);
  assert.deepEqual(alone.result.pulls.map((p) => p.pr), [22]);
  checks.set(alone.result.commit, success());
  const merged = await cli('merge', ['--pr', '22']);
  assert.equal(merged.result.merged, true);
  assert.equal(puts.at(-1).body.commit_message, `Auto-Merged-By: test-runner\nBatch-Tested: ${alone.result.commit}`);
});

test('batch: a batch branch built by hand with an edited tree / it proves nothing, the pull request still needs a batch', async () => {
  pulls.get(21).state = 'closed';
  const from = baseTip();
  const head = openPull(31, 'a', 'docs/a.md', 'a again\n', from, '2026-11-06T00:00:00Z');
  const base = advanceBase('docs/owner.md', 'owner once more\n');
  // A merge commit of the base and the head whose tree is the base's: the head's change is missing.
  const edited = sh('commit-tree', `${base}^{tree}`, '-p', base, '-p', head, '-m', `Batch test: merge #31\n\nBatch-Base: ${base}`);
  sh('push', '-q', 'origin', `${edited}:refs/heads/claude/batch-${base}-1`);
  checks.set(edited, success());
  const { result } = await evaluate(31);
  assert.equal(result.verdict, 'test:batch');
  assert.deepEqual(codes(result), ['batch-needed']);
  // The kit's own batch on the same base takes the next number and is the evidence.
  const built = await cli('batch');
  assert.equal(built.result.branch, `claude/batch-${base}-2`);
  checks.set(built.result.commit, success());
  const ok = await evaluate(31);
  assert.equal(ok.result.verdict, 'merge');
  assert.equal(ok.result.merge.batch, built.result.commit);
});

test('batch: the base tip names a batch but holds another tree / every queue pull request is blocked until the base moves', async () => {
  const named = (await evaluate(31)).result.merge.batch;
  advanceBase('docs/owner.md', 'not what the batch held\n', `chore: by hand\n\nBatch-Tested: ${named}`);
  const blocked = await evaluate(31);
  assert.equal(blocked.result.verdict, 'blocked:batch');
  assert.ok(codes(blocked.result).includes('batch-tree-mismatch'));
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'none');
  // The lane is free again once another commit lands on the base.
  advanceBase('docs/owner.md', 'moved on\n');
  assert.equal((await evaluate(31)).result.verdict, 'test:batch');
  // A base tip that names a commit origin does not have: the query fails, and nothing is answered.
  advanceBase('docs/owner.md', 'moved on again\n', `chore: by hand\n\nBatch-Tested: ${'1'.repeat(40)}`);
  const lost = await evaluate(31);
  assert.equal(lost.result.verdict, 'blocked:input');
  assert.deepEqual(codes(lost.result), ['collect-failed']);
  assert.equal((await cli('tend')).result.error, 'collect-failed');
  assert.equal(sh('for-each-ref', 'refs/agent-pipeline-kit'), '');
  advanceBase('docs/owner.md', 'and on\n');
});

test('batch: second in a passed batch whose first is parked, then it fails alone / it is fixed, and merges on the first batch once the first has merged', async () => {
  pulls.get(31).state = 'closed';
  const from = baseTip();
  openPull(41, 'a', 'docs/a.md', 'a 41\n', from, '2026-11-07T00:00:00Z');
  openPull(42, 'b', 'docs/b.md', 'b 42\n', from, '2026-11-08T00:00:00Z');
  advanceBase('docs/owner.md', 'owner 4\n');
  const both = await cli('batch');
  assert.deepEqual(both.result.pulls.map((p) => p.pr), [41, 42]);
  checks.set(both.result.commit, success());
  pulls.get(41).draft = true;
  assert.deepEqual(codes((await evaluate(42)).result), ['batch-order']);
  // Nothing before it merges, so it gets a batch of its own, which fails.
  const tended = await cli('tend');
  assert.equal(tended.result.action, 'batch');
  assert.deepEqual(tended.result.pulls.map((p) => p.pr), [42]);
  const alone = await cli('batch');
  assert.deepEqual(alone.result.pulls.map((p) => p.pr), [42]);
  checks.set(alone.result.commit, failure());
  const stuck = await evaluate(42);
  assert.equal(stuck.result.verdict, 'fix:ci');
  assert.deepEqual(codes(stuck.result), ['batch-check-failed']);
  const next = await cli('tend');
  assert.equal(next.result.action, 'fix');
  assert.equal(next.result.pr, 42);
  assert.equal((await cli('batch')).result.reason, 'tend-first');
  // The first is released and merges; the second is then next in the batch that passed.
  pulls.get(41).draft = false;
  assert.equal((await cli('merge', ['--pr', '41'])).result.merged, true);
  const second = await evaluate(42);
  assert.equal(second.result.verdict, 'merge');
  assert.equal(second.result.merge.batch, both.result.commit);
  assert.equal((await cli('merge', ['--pr', '42'])).result.merged, true);
});

test('batch: the required check was cancelled on the batch / blocked, and no further batch is built for it', async () => {
  const from = baseTip();
  openPull(51, 'd', 'docs/d.md', 'd 51\n', from, '2026-11-09T00:00:00Z');
  advanceBase('docs/owner.md', 'owner 5\n');
  const built = await cli('batch');
  assert.equal(built.result.created, true);
  checks.set(built.result.commit, [checkRun({ name: 'test', conclusion: 'cancelled' })]);
  const { result } = await evaluate(51);
  assert.equal(result.verdict, 'blocked:batch');
  assert.deepEqual(result.reasons, [{ verdict: 'blocked:batch', code: 'batch-check-conclusion', detail: `test on ${built.result.commit}` }]);
  assert.equal((await cli('tend')).result.action, 'none');
  const branches = batchBranches().length;
  const again = await cli('batch');
  assert.equal(again.code, 1);
  assert.equal(again.result.reason, 'nothing-to-test');
  assert.equal(batchBranches().length, branches);
  // The check is run again and passes: the latest run counts.
  checks.set(built.result.commit, [checkRun({ name: 'test', conclusion: 'cancelled' }), checkRun({ name: 'test', id: 101, started_at: '2026-11-10T09:10:00Z' })]);
  assert.equal((await evaluate(51)).result.verdict, 'merge');
});

test('batch: the only pull request conflicts with the base though GitHub has not said so / nothing is pushed, the conflict is reported', async () => {
  pulls.get(51).state = 'closed';
  const from = baseTip();
  openPull(61, 'e', 'docs/owner.md', 'owner by item e\n', from, '2026-11-10T00:00:00Z');
  advanceBase('docs/owner.md', 'owner 6\n');
  assert.equal((await cli('tend')).result.action, 'batch');
  const branches = batchBranches().length;
  const { code, result } = await cli('batch');
  assert.equal(code, 1);
  assert.deepEqual(result, { created: false, reason: 'no-clean-merge', conflicts: [61], kit });
  assert.equal(batchBranches().length, branches);
  assert.equal(sh('for-each-ref', 'refs/agent-pipeline-kit'), '');
});

// What lands on batch evidence is the head's step in the batch, not the diff of the pull request.
let renamed;

test('batch: the base renamed the file the pull request edits to a floor path / the passed batch does not merge it, the owner is asked', async () => {
  pulls.get(61).state = 'closed';
  const from = baseTip();
  const head = openPull(71, 'a', 'docs/a.md', 'a 71\n', from, '2026-11-11T00:00:00Z');
  sh('checkout', '-q', '-B', 'main', from);
  sh('mv', 'docs/a.md', 'AGENTS.md');
  const base = commit('chore: owner renames a file');
  sh('push', '-q', 'origin', 'main');
  // The diff of the pull request names only the old path; the merge carries the edit to the new one.
  assert.equal(sh('diff', '--name-only', from, head), 'docs/a.md');
  const built = await cli('batch');
  assert.equal(built.result.created, true);
  assert.deepEqual(built.result.pulls.map((p) => p.pr), [71]);
  renamed = built.result.commit;
  assert.equal(git(origin, 'show', `${renamed}:AGENTS.md`), 'a 71');
  assert.equal(sh('diff', '--name-only', base, renamed), 'AGENTS.md');
  // While the batch is checked the pull request waits like any other.
  assert.deepEqual(codes((await evaluate(71)).result), ['batch-pending']);
  checks.set(renamed, success());
  const { code, result } = await evaluate(71);
  assert.equal(code, 1);
  assert.equal(result.verdict, 'hold:owner');
  assert.equal(result.merge, null);
  assert.deepEqual(result.reasons, [{ verdict: 'hold:owner', code: 'batch-step-rule', detail: `floor agents.md on ${renamed}` }]);
  const writes = puts.length;
  const merged = await cli('merge', ['--pr', '71']);
  assert.notEqual(merged.code, 0);
  assert.equal(puts.length, writes);
  assert.equal((await cli('tend')).result.action, 'none');
  assert.equal((await cli('batch')).result.reason, 'nothing-to-test');
});

test('batch: replay of that pull request merged by hand with the batch named / the replay holds it for the same reason', async () => {
  land(71, { commit_title: 'feat: a (#71)', commit_message: `Auto-Merged-By: test-runner\nBatch-Tested: ${renamed}` });
  const { result } = await cli('replay', ['--pr', '71', '--manifest', manifestFile]);
  assert.equal(result.verdict, 'hold:owner');
  assert.deepEqual(result.reasons, [{ verdict: 'hold:owner', code: 'batch-step-rule', detail: `floor agents.md on ${renamed}` }]);
});

test('batch: a section rule, and the base adds a heading above the line the pull request edits / merge before the heading, the owner after it', async () => {
  const lines = (...extra) => ['# Backlog', '', '## Ready', '', '- a', '- b', '- c', ...extra, '- d', '- e', '- f', '- g', '- h', ''].join('\n');
  const withRule = JSON.parse(manifest());
  withRule.content_rules = { sections_only: [{ glob: 'docs/backlog.md', sections: ['## Ready'] }] };
  advanceBase('.agent-line/manifest.json', JSON.stringify(withRule));
  const from = advanceBase('docs/backlog.md', lines());
  openPull(72, 'b', 'docs/backlog.md', lines().replace('- h', '- h edited by item b'), from, '2026-11-12T00:00:00Z');
  // The base moves elsewhere: the step lands the edit under `## Ready`, as the diff says.
  advanceBase('docs/owner.md', 'owner 7\n');
  const first = await cli('batch');
  assert.deepEqual(first.result.pulls.map((p) => p.pr), [72]);
  checks.set(first.result.commit, success());
  const ok = await evaluate(72);
  assert.equal(ok.result.verdict, 'merge', JSON.stringify(ok.result.reasons));
  assert.equal(ok.result.merge.batch, first.result.commit);
  // The base adds a heading: the same edit now lands in a section the rule does not allow.
  advanceBase('docs/backlog.md', lines('', '## Owner only', ''));
  assert.equal((await evaluate(72)).result.verdict, 'test:batch');
  const second = await cli('batch');
  assert.equal(second.result.created, true);
  assert.match(git(origin, 'show', `${second.result.commit}:docs/backlog.md`), /## Owner only\n\n- d\n- e\n- f\n- g\n- h edited by item b/);
  checks.set(second.result.commit, success());
  const { result } = await evaluate(72);
  assert.equal(result.verdict, 'hold:owner');
  assert.equal(result.reasons.length, 1);
  assert.equal(result.reasons[0].code, 'batch-step-rule');
  assert.match(result.reasons[0].detail, new RegExp(`docs/backlog\\.md.* on ${second.result.commit}$`));
  assert.equal(sh('for-each-ref', 'refs/agent-pipeline-kit'), '');
});

test('batch: two heads, and the base renamed the file the second edits to a floor path / each is judged on its own step: the first merges, the second is held', async () => {
  pulls.get(72).state = 'closed';
  const from = baseTip();
  openPull(81, 'd', 'docs/d.md', 'd 81\n', from, '2026-11-13T00:00:00Z');
  openPull(82, 'e', 'docs/e.md', 'e 82\n', from, '2026-11-14T00:00:00Z');
  sh('checkout', '-q', '-B', 'main', from);
  sh('mv', 'docs/e.md', 'CLAUDE.md');
  commit('chore: owner renames another file');
  sh('push', '-q', 'origin', 'main');
  const built = await cli('batch');
  assert.deepEqual(built.result.pulls.map((p) => p.pr), [81, 82]);
  const batch = built.result.commit;
  checks.set(batch, success());
  // The first head's step changed only its own file: neither the second head's step nor the base's rename counts against it.
  assert.equal(sh('diff', '--name-only', `${batch}~2`, `${batch}~1`), 'docs/d.md');
  const first = await evaluate(81);
  assert.equal(first.result.verdict, 'merge', JSON.stringify(first.result.reasons));
  assert.equal(first.result.merge.batch, batch);
  assert.deepEqual(codes((await evaluate(82)).result), ['batch-order']);
  assert.equal((await cli('merge', ['--pr', '81'])).result.merged, true);
  // The second head is next, and its step landed the edit in the renamed file.
  assert.equal(sh('diff', '--name-only', `${batch}~1`, batch), 'CLAUDE.md');
  const second = await evaluate(82);
  assert.equal(second.result.verdict, 'hold:owner');
  assert.deepEqual(second.result.reasons, [{ verdict: 'hold:owner', code: 'batch-step-rule', detail: `floor claude.md on ${batch}` }]);
});
