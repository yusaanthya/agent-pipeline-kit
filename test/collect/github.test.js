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

const UUID = '5480325c-0000-4000-8000-00000000abcd';

test('github: enqueuePull sends one PUT to merge-async with merge_action and sha as JSON on standard input', async () => {
  const r = recorder(reply(`{"status":"pending","details":{"uuid":"${UUID}"}}`, 0));
  const answer = await makeGithub(r.run).enqueuePull('owner/repo', 7, { sha: 'a'.repeat(40) });
  assert.deepEqual(answer, { code: 0, answer: { status: 'pending', details: { uuid: UUID } }, detail: '' });
  assert.equal(r.calls.length, 1);
  const [{ cmd, args, options }] = r.calls;
  assert.equal(cmd, 'gh');
  assert.deepEqual(args, ['api', '--method', 'PUT', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json',
    '/repos/owner/repo/pulls/7/merge-async', '--input', '-']);
  assert.deepEqual(JSON.parse(options.input), { merge_action: 'merge_queue', sha: 'a'.repeat(40) });
});

test('github: enqueuePull resolves on a refusal with the parsed body and gh\'s message, and on a body that is not JSON', async () => {
  const refused = await makeGithub(recorder(reply('{"status":"failed","details":{"message":"Pull request head branch was modified."}}', 1, 'gh: HTTP 400 (HTTP 400)')).run)
    .enqueuePull('owner/repo', 7, { sha: 'a'.repeat(40) });
  assert.deepEqual(refused, { code: 1, answer: { status: 'failed', details: { message: 'Pull request head branch was modified.' } }, detail: 'gh: HTTP 400 (HTTP 400)' });
  const garbled = await makeGithub(recorder(reply('not json')).run).enqueuePull('owner/repo', 7, { sha: 'a'.repeat(40) });
  assert.equal(garbled.answer, null);
});

test('github: enqueueStatus is one GET of the request by its uuid', async () => {
  const r = recorder(reply('{"status":"enqueued"}'));
  assert.deepEqual(await makeGithub(r.run).enqueueStatus('owner/repo', 7, UUID), { status: 'enqueued' });
  assert.deepEqual(r.calls[0].args, ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', `/repos/owner/repo/pulls/7/merge-async/${UUID}`]);
});

test('github: enqueuePull and enqueueStatus refuse an unexpected repository, number, head or uuid before any call', async () => {
  const r = recorder(reply('{}'));
  const gh = makeGithub(r.run);
  for (const [repo, number, sha] of [
    ['owner/..', 7, 'a'.repeat(40)], ['owner', 7, 'a'.repeat(40)], ['owner/repo/x', 7, 'a'.repeat(40)], ['owner/repo', 0, 'a'.repeat(40)], ['owner/repo', '7', 'a'.repeat(40)],
    ['owner/repo', 7, 'A'.repeat(40)], ['owner/repo', 7, 'a'.repeat(39)], ['owner/repo', 7, undefined],
  ]) {
    await assert.rejects(gh.enqueuePull(repo, number, { sha }), /refusing/, `${repo} ${number} ${sha}`);
  }
  for (const [repo, number, uuid] of [
    ['owner/..', 7, UUID], ['owner/repo', -1, UUID], ['owner/repo', 7, '../../merge'], ['owner/repo', 7, `${UUID}/x`], ['owner/repo', 7, UUID.toUpperCase()],
    ['owner/repo', 7, `${UUID}?x=1`], ['owner/repo', 7, ''], ['owner/repo', 7, undefined],
  ]) {
    await assert.rejects(gh.enqueueStatus(repo, number, uuid), /refusing/, `${repo} ${number} ${uuid}`);
  }
  assert.equal(r.calls.length, 0);
});

test('github: enqueuePull rejects only when gh gives no answer', async () => {
  const run = async () => { throw new Error('gh failed: timed out'); };
  await assert.rejects(makeGithub(run).enqueuePull('owner/repo', 7, { sha: 'a'.repeat(40) }), /timed out/);
});
