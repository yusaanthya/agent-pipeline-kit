import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGithub } from '../../src/collect/github.js';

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
