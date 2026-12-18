import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../src/pr-review.js', import.meta.url));
const examples = fileURLToPath(new URL('../../examples/pr-review/', import.meta.url));
const snapshotFile = join(examples, 'snapshot.json');
const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));

function run(status, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: '' } });
  assert.equal(result.status, status, result.stderr);
  if (status === 2) {
    assert.equal(result.stdout, '');
    assert.ok(result.stderr);
    return;
  }
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function scratch(t) {
  const path = mkdtempSync(join(tmpdir(), 'pr-review-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('npm can still select the gate by package name with two distinct executables', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.bin['agent-pipeline-gate'], 'src/cli.js');
  assert.equal(pkg.bin[pkg.name], pkg.bin['agent-pipeline-gate']);
  assert.equal(pkg.bin['pr-review'], 'src/pr-review.js');
});

test('pr-review examples work offline with no git or gh on PATH', () => {
  const ready = run(0, 'decide', '--snapshot', snapshotFile);
  assert.equal(ready.action, 'ready');
  assert.equal(ready.headSha, snapshot.headSha);
  const report = run(0, 'replay', '--cases', join(examples, 'cases'));
  assert.equal(report.results[0].action, 'handoff');
  assert.equal(report.summary.mismatches, 0);
});

test('decide exits 1 with a reason when the reviewed head changed', (t) => {
  const path = join(scratch(t), 'snapshot.json');
  const stale = { ...snapshot, review: { ...snapshot.review, headSha: 'c'.repeat(40) } };
  writeFileSync(path, JSON.stringify(stale));
  const result = run(1, 'decide', '--snapshot', path);
  assert.equal(result.action, 'review');
  assert.ok(result.reasons.includes('head-changed'));
});

test('replay sorts case files, reports mismatches and separates missing labels', (t) => {
  const dir = scratch(t);
  const row = { id: 'known', source: 'synthetic', expected: 'wait', snapshot };
  writeFileSync(join(dir, 'z.json'), JSON.stringify(row));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ ...row, id: 'unknown', expected: null }));
  const report = run(1, 'replay', '--cases', dir);
  assert.deepEqual(report.results.map((r) => r.id), ['unknown', 'known']);
  assert.equal(report.summary.mismatches, 1);
  assert.equal(report.summary.synthetic.cli.falseAllows.denominator, 1);
});

test('pr-review rejects bad arguments, empty suites and unreadable data without a partial report', (t) => {
  const dir = scratch(t);
  run(2, 'merge', '--snapshot', snapshotFile);
  run(2, 'decide', '--snapshot', snapshotFile, '--apply');
  run(2, 'replay', '--cases', dir);
  run(2, 'decide', '--snapshot', join(dir, 'missing.json'));
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ id: 'a', source: 'synthetic', expected: 'ready', snapshot }));
  writeFileSync(join(dir, 'b.json'), '{');
  run(2, 'replay', '--cases', dir);
});
