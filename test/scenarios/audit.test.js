// The `audit` command against a simulated GitHub API: a commit graph, a base tip
// and the pull requests. Only `gh api` GET calls may be made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../../src/cli.js';

const KIT = '7'.repeat(40);
const sha = (n) => String(n).padStart(40, '0');
const GITHUB = { login: 'web-flow', verified: true };
const AGENT = { login: 'agent', verified: false };

function world() {
  const commits = new Map();
  const pulls = [];
  // `fail` makes a path answer with an error; `edit` changes the answer of a path before it is sent.
  const state = { tip: null, fail: null, edit: null, calls: [] };
  const add = (n, parents, by = GITHUB) => { commits.set(sha(n), { parents: parents.map(sha), ...by }); state.tip = sha(n); return sha(n); };
  const pull = (number, merge, head, extra = {}) => pulls.push({
    number, merged_at: '2026-11-10T12:00:00Z', merge_commit_sha: merge === null ? null : sha(merge), head: { sha: sha(head) }, base: { ref: 'preview/main' }, ...extra,
  });
  // Everything reachable from the tip, newest first, as the commit list gives it.
  const reachable = () => {
    const order = [];
    const seen = new Set();
    const queue = [state.tip];
    while (queue.length > 0) {
      const at = queue.shift();
      if (seen.has(at) || !commits.has(at)) continue;
      seen.add(at);
      order.push(at);
      queue.push(...commits.get(at).parents);
    }
    return order;
  };
  const send = (body, code = 0) => ({ stdout: Buffer.from(JSON.stringify(body)), stderr: Buffer.from(code === 0 ? '' : 'HTTP 500'), code });
  let reply = send;
  const run = async (cmd, args) => {
    state.calls.push({ cmd, args });
    if (cmd === 'git') {
      assert.deepEqual(args.slice(-2), ['rev-parse', 'HEAD']);
      return { stdout: Buffer.from(`${KIT}\n`), stderr: Buffer.alloc(0), code: 0 };
    }
    assert.equal(cmd, 'gh');
    assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET']);
    const path = args[args.length - 1];
    if (state.fail !== null && state.fail.test(path)) return reply({ message: 'error' }, 1);
    reply = (body) => send(state.edit === null ? body : state.edit(path, body));
    let m;
    if (path === '/repos/owner/repo/git/ref/heads/preview/main') return reply({ ref: 'refs/heads/preview/main', object: { sha: state.tip } });
    if ((m = /^\/repos\/owner\/repo\/commits\?sha=([0-9a-f]{40})&per_page=100&page=(\d+)$/.exec(path))) {
      assert.equal(m[1], state.tip);
      const page = Number(m[2]);
      return reply(reachable().slice((page - 1) * 100, page * 100).map((s) => {
        const c = commits.get(s);
        return { sha: s, parents: c.parents.map((p) => ({ sha: p })), committer: c.login === null ? null : { login: c.login }, commit: { verification: { verified: c.verified } } };
      }));
    }
    if ((m = /^\/repos\/owner\/repo\/pulls\?state=closed&base=preview%2Fmain&per_page=100&page=(\d+)$/.exec(path))) {
      return reply(pulls.slice((Number(m[1]) - 1) * 100, Number(m[1]) * 100));
    }
    assert.fail(`no canned reply for ${path}`);
  };
  return { add, pull, run, state };
}

async function audit(w, from = 1, argv = null) {
  const out = [];
  const err = [];
  const code = await main(argv ?? ['audit', '--repo', 'owner/repo', '--base', 'preview/main', '--from', sha(from)], {
    run: w.run, cliDir: '/kit', out: (line) => out.push(line), err: (line) => err.push(line),
  });
  return { code, result: out.length === 1 ? JSON.parse(out[0]) : null, out, err };
}
const pagesRead = (w) => w.state.calls.filter((c) => c.cmd === 'gh' && /\/commits\?/.test(c.args.at(-1))).length;

// The start 1, then a squash merge (#11) and a merge commit (#12) made by GitHub.
function clean() {
  const w = world();
  w.add(1, []);
  w.add(2, [1]);
  w.add(30, [1], AGENT);
  w.add(3, [2, 30]);
  w.pull(11, 2, 20);
  w.pull(12, 3, 30);
  return w;
}

test('audit command: only merges GitHub made since the start / one JSON object, no finding, exit 0', async () => {
  const w = clean();
  const { code, result, out } = await audit(w);
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  assert.deepEqual(result, { repo: 'owner/repo', base: 'preview/main', from: sha(1), tip: sha(3), checked: 2, findings: [], kit: KIT });
  // It read the tip first, then the commits, then the pull requests, and nothing else.
  assert.deepEqual(w.state.calls.filter((c) => c.cmd === 'gh').map((c) => c.args.at(-1).replace(/\?.*$/, '')), [
    '/repos/owner/repo/git/ref/heads/preview/main', '/repos/owner/repo/commits', '/repos/owner/repo/pulls',
  ]);
});

test('audit command: a commit pushed straight to the base / no-pull-request, exit 1', async () => {
  const w = clean();
  w.add(4, [3], AGENT);
  // A closed pull request that was never merged does not vouch for the commit GitHub names on it.
  w.pull(13, 4, 40, { merged_at: null });
  const { code, result } = await audit(w);
  assert.equal(code, 1);
  assert.equal(result.checked, 3);
  assert.deepEqual(result.findings, [{ commit: sha(4), reason: 'no-pull-request' }]);
});

test('audit command: the base moved to the head of a pull request, which GitHub shows as merged / pushed-head', async () => {
  const w = clean();
  w.add(4, [3], AGENT);
  w.add(5, [4], AGENT);
  w.pull(13, 5, 5);
  const { code, result } = await audit(w);
  assert.equal(code, 1);
  assert.deepEqual(result.findings, [
    { commit: sha(5), reason: 'pushed-head', pr: 13 },
    { commit: sha(5), reason: 'not-made-by-github', pr: 13 },
    { commit: sha(4), reason: 'no-pull-request' },
  ]);
});

test('audit command: a merge commit made elsewhere and pushed, which GitHub shows as merged / not-made-by-github', async () => {
  for (const by of [AGENT, { login: 'web-flow', verified: false }, { login: 'owner', verified: true }, { login: null, verified: true }]) {
    const w = clean();
    w.add(40, [1], AGENT);
    w.add(4, [3, 40], by);
    w.pull(13, 4, 40);
    const { code, result } = await audit(w);
    assert.equal(code, 1);
    assert.deepEqual(result.findings, [{ commit: sha(4), reason: 'not-made-by-github', pr: 13 }]);
  }
});

test('audit command: the start is not on the first-parent history of the base / start-not-in-history, exit 1', async () => {
  const w = clean();
  w.pull(10, 1, 9);
  for (const from of [99, 30]) {
    const { code, result } = await audit(w, from);
    assert.equal(code, 1);
    assert.equal(result.checked, 3);
    assert.deepEqual(result.findings, [{ commit: sha(1), reason: 'start-not-in-history' }]);
  }
});

test('audit command: the start is the tip / nothing to check, and the commit list is not read', async () => {
  const w = clean();
  const { code, result } = await audit(w, 3);
  assert.equal(code, 0);
  assert.equal(result.checked, 0);
  assert.equal(pagesRead(w), 0);
});

test('audit command: a long history / the commit list is read only as far as the start', async () => {
  const w = world();
  w.add(1000, []);
  for (let n = 1001; n <= 1250; n += 1) { w.add(n, [n - 1]); w.pull(n, n, n + 5000); }
  const near = await audit(w, 1245);
  assert.equal(near.code, 0);
  assert.equal(near.result.checked, 5);
  assert.equal(pagesRead(w), 1);
  w.state.calls.length = 0;
  const far = await audit(w, 1010);
  assert.equal(far.code, 0);
  assert.equal(far.result.checked, 240);
  assert.equal(pagesRead(w), 3);
});

test('audit command: the start is more than 10,000 commits behind the tip / collect-failed after 100 pages, no findings', async () => {
  const w = world();
  w.add(1000, []);
  for (let n = 1001; n <= 11200; n += 1) w.add(n, [n - 1]);
  const { code, result } = await audit(w, 1000);
  assert.equal(code, 1);
  assert.equal(result.error, 'collect-failed');
  assert.match(result.detail, /not within 10000 commits/);
  assert.equal(pagesRead(w), 100);
});

test('audit command: a GitHub query fails or answers something unexpected / collect-failed, no findings, exit 1', async () => {
  for (const fail of [/\/git\/ref\//, /\/commits\?/, /\/pulls\?/]) {
    const w = clean();
    w.add(4, [3], AGENT);
    w.state.fail = fail;
    const { code, result } = await audit(w);
    assert.equal(code, 1);
    assert.equal(result.error, 'collect-failed');
    assert.equal(result.kit, KIT);
    assert.equal(Object.hasOwn(result, 'findings'), false);
  }
  // A merged pull request into another base in the answer: the list is not what was asked for.
  const w = clean();
  w.pull(14, 2, 21, { base: { ref: 'main' } });
  assert.equal((await audit(w)).result.error, 'collect-failed');
  // Answers of an unexpected shape: each is an error, never a commit or pull request taken as it is.
  const commitList = (change) => (path, body) => (/\/commits\?/.test(path) ? change(body) : body);
  const pullList = (change) => (path, body) => (/\/pulls\?/.test(path) ? change(body) : body);
  for (const edit of [
    (path, body) => (/\/git\/ref\//.test(path) ? { object: { sha: 'main' } } : body),
    commitList(() => ({ message: 'not a list' })),
    commitList(() => []),
    commitList((list) => list.map((c) => ({ ...c, commit: {} }))),
    commitList((list) => list.map((c) => ({ ...c, commit: { verification: { verified: 'yes' } } }))),
    commitList((list) => list.map((c) => ({ ...c, parents: [{ sha: 'abc' }] }))),
    commitList((list) => list.map((c) => ({ ...c, sha: 'abc' }))),
    pullList((list) => list.map((p) => ({ ...p, merge_commit_sha: 'abc' }))),
    pullList((list) => list.map((p) => ({ ...p, head: {} }))),
    pullList((list) => list.map((p) => ({ ...p, number: '11' }))),
  ]) {
    const bad = clean();
    bad.add(4, [3], AGENT);
    bad.state.edit = edit;
    const { code, result } = await audit(bad);
    assert.equal(code, 1);
    assert.equal(result.error, 'collect-failed', JSON.stringify(result));
    assert.equal(Object.hasOwn(result, 'findings'), false);
  }
});

test('audit command: the parents in the commit list loop / collect-failed that names the loop, no hang', async () => {
  for (const loop of [
    (c) => ({ ...c, parents: [{ sha: c.sha }] }),
    (c) => (c.sha === sha(3) ? { ...c, parents: [{ sha: sha(4) }] } : c),
  ]) {
    const w = clean();
    w.add(4, [3], AGENT);
    w.state.edit = (path, body) => (/\/commits\?/.test(path) ? body.map(loop) : body);
    const { code, result } = await audit(w);
    assert.equal(code, 1);
    assert.equal(result.error, 'collect-failed');
    assert.match(result.detail, /first-parent history loops at/);
    assert.equal(Object.hasOwn(result, 'findings'), false);
  }
});

test('audit command: usage errors / exit 2, nothing queried', async () => {
  const base = ['audit', '--repo', 'owner/repo', '--base', 'preview/main'];
  for (const argv of [
    base,
    [...base, '--from', 'abc123'],
    [...base, '--from', 'A'.repeat(40)],
    [...base, '--from', sha(1), '--repo-dir', '/clone'],
    ['audit', '--repo', 'owner/repo', '--base', 'bad..name', '--from', sha(1)],
    ['audit', '--repo', 'owner', '--base', 'main', '--from', sha(1)],
  ]) {
    const w = clean();
    const { code, out, err } = await audit(w, 1, argv);
    assert.equal(code, 2, argv.join(' '));
    assert.equal(out.length, 0);
    assert.match(err.join('\n'), /usage/i);
    assert.equal(w.state.calls.length, 0);
  }
});
