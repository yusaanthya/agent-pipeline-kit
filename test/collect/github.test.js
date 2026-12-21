import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENQUEUE_MUTATION, makeGithub, QUEUE_STATE_QUERY } from '../../src/collect/github.js';

const reply = (stdout, code = 0, stderr = '') => ({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), code });
const recorder = (answer) => {
  const calls = [];
  const run = async (cmd, args, options) => { calls.push({ cmd, args, options }); return answer; };
  return { calls, run };
};
const body = { method: 'squash', sha: 'a'.repeat(40), title: '@ add "x"', message: 'Auto-Merged-By: test-runner' };

test('github: mergePull sends one PUT with the body as JSON on standard input, never as -f or -F fields', async () => {
  const r = recorder(reply('{"merged":true,"sha":"e"}'));
  const response = await makeGithub(r.run).mergePull('owner/repo', 7, body);
  assert.deepEqual(response, { merged: true, sha: 'e' });
  assert.equal(r.calls.length, 1);
  const [{ cmd, args, options }] = r.calls;
  assert.equal(cmd, 'gh');
  assert.deepEqual(args, ['api', '--method', 'PUT', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json',
    '/repos/owner/repo/pulls/7/merge', '--input', '-']);
  assert.deepEqual(JSON.parse(options.input), { merge_method: 'squash', sha: 'a'.repeat(40), commit_title: '@ add "x"', commit_message: 'Auto-Merged-By: test-runner' });
  assert.ok(!args.some((a) => a === '-f' || a === '-F' || a.includes('@ add')));
});

test('github: mergePull refuses a repository or number that does not build the merge path of one pull request', async () => {
  const r = recorder(reply('{}'));
  const gh = makeGithub(r.run);
  for (const [repo, number] of [
    ['owner/..', 7], ['../repo', 7], ['owner', 7], ['owner/repo/extra', 7], ['owner/repo?x=1', 7], ['owner/re po', 7], ['owner/repo\n', 7],
    ['owner/repo', 0], ['owner/repo', -1], ['owner/repo', 1.5], ['owner/repo', '7'], ['owner/repo', '7/../x'], [undefined, 7], ['owner/repo', undefined],
  ]) {
    await assert.rejects(gh.mergePull(repo, number, body), /refusing/, `${repo} ${number}`);
  }
  assert.equal(r.calls.length, 0);
});

test('github: mergePull throws on a gh failure and on a body that is not JSON', async () => {
  await assert.rejects(makeGithub(recorder(reply('', 1, 'HTTP 409: Head branch was modified')).run).mergePull('owner/repo', 7, body), /HTTP 409/);
  await assert.rejects(makeGithub(recorder(reply('not json')).run).mergePull('owner/repo', 7, body), /invalid JSON/);
});

test('github: get is unchanged and still refuses a path outside /repos/', async () => {
  const r = recorder(reply('{}'));
  await assert.rejects(makeGithub(r.run).get('/user'), /refusing an unexpected API path/);
  assert.equal(r.calls.length, 0);
  await makeGithub(r.run).get('/repos/owner/repo');
  assert.deepEqual(r.calls[0].args, ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', '/repos/owner/repo']);
  assert.equal(r.calls[0].options.input, undefined);
});

test('github: queueState sends one fixed GraphQL query with the values as variables on standard input', async () => {
  const r = recorder(reply('{"data":{}}'));
  const answer = await makeGithub(r.run).queueState('owner/repo', 7, 'main');
  assert.deepEqual(answer, { data: {} });
  assert.equal(r.calls.length, 1);
  const [{ cmd, args, options }] = r.calls;
  assert.equal(cmd, 'gh');
  assert.deepEqual(args, ['api', '--method', 'POST', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json', 'graphql', '--input', '-']);
  const sent = JSON.parse(options.input);
  assert.equal(sent.query, QUEUE_STATE_QUERY);
  assert.match(sent.query, /^query\(/);
  assert.deepEqual(sent.variables, { owner: 'owner', name: 'repo', number: 7, base: 'main' });
});

test('github: enqueuePull sends the one fixed mutation with the node id and the head SHA as variables', async () => {
  const r = recorder(reply('{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"state":"QUEUED"}}}}'));
  const answer = await makeGithub(r.run).enqueuePull('owner/repo', 7, { pullId: 'PR_kwDO_x-1=', sha: 'a'.repeat(40) });
  assert.deepEqual(answer, { data: { enqueuePullRequest: { mergeQueueEntry: { state: 'QUEUED' } } } });
  assert.equal(r.calls.length, 1);
  const [{ args, options }] = r.calls;
  assert.deepEqual(args, ['api', '--method', 'POST', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json', 'graphql', '--input', '-']);
  const sent = JSON.parse(options.input);
  assert.equal(sent.query, ENQUEUE_MUTATION);
  assert.deepEqual(sent.variables, { pullRequestId: 'PR_kwDO_x-1=', expectedHeadOid: 'a'.repeat(40) });
});

test('github: enqueuePull and queueState refuse an unexpected repository, number, node id, head or branch before any call', async () => {
  const r = recorder(reply('{}'));
  const gh = makeGithub(r.run);
  const ok = { pullId: 'PR_x', sha: 'a'.repeat(40) };
  for (const [repo, number, extra] of [
    ['owner/..', 7, {}], ['owner', 7, {}], ['owner/repo/x', 7, {}], ['owner/repo', 0, {}], ['owner/repo', '7', {}],
    ['owner/repo', 7, { pullId: 'PR x' }], ['owner/repo', 7, { pullId: '"}) { x }' }], ['owner/repo', 7, { pullId: '' }], ['owner/repo', 7, { pullId: undefined }],
    ['owner/repo', 7, { sha: 'A'.repeat(40) }], ['owner/repo', 7, { sha: 'a'.repeat(39) }], ['owner/repo', 7, { sha: undefined }],
  ]) {
    await assert.rejects(gh.enqueuePull(repo, number, { ...ok, ...extra }), /refusing/, `${repo} ${number} ${JSON.stringify(extra)}`);
  }
  for (const [repo, number, base] of [['owner/..', 7, 'main'], ['owner/repo', -1, 'main'], ['owner/repo', 7, ''], ['owner/repo', 7, undefined]]) {
    await assert.rejects(gh.queueState(repo, number, base), /refusing/, `${repo} ${number} ${base}`);
  }
  assert.equal(r.calls.length, 0);
});

test('github: a GraphQL failure throws with GitHub\'s message; an answer that is not JSON throws', async () => {
  const refused = reply('{"errors":[{"message":"expected head oid does not match the current head oid"}]}', 1, 'gh: expected head oid does not match the current head oid');
  await assert.rejects(makeGithub(recorder(refused).run).enqueuePull('owner/repo', 7, { pullId: 'PR_x', sha: 'a'.repeat(40) }), /enqueue failed \(exit 1\): gh: expected head oid does not match/);
  await assert.rejects(makeGithub(recorder(reply('not json')).run).queueState('owner/repo', 7, 'main'), /invalid JSON/);
});
