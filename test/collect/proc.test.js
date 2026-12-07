import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { run } from '../../src/collect/proc.js';

test('proc: an allowed command runs and its output is returned', async () => {
  const result = await run('git', ['--version']);
  assert.equal(result.code, 0);
  assert.match(result.stdout.toString('utf8'), /^git version /);
});

test('proc: a command other than git and gh is refused and never spawned', async () => {
  for (const cmd of ['sh', 'node']) {
    await assert.rejects(run(cmd, ['-e', '0']), new RegExp(`refusing to spawn ${cmd}`));
  }
});

test('proc: input is written to the standard input of the process', async () => {
  const input = 'a title that begins with @ and holds "quotes"\n';
  const result = await run('git', ['hash-object', '--stdin'], { input });
  const expected = createHash('sha1').update(`blob ${Buffer.byteLength(input)}\0`).update(input).digest('hex');
  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString('utf8').trim(), expected);
});

test('proc: without input nothing is written to the standard input', async () => {
  const result = await run('git', ['--version'], {});
  assert.equal(result.code, 0);
});

test('proc: input that is not a string is refused and nothing is spawned', async () => {
  await assert.rejects(run('git', ['hash-object', '--stdin'], { input: 42 }), /input must be a string/);
});
