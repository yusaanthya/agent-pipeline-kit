// The documentation's own checks: length, links and the command table.
// AGENTS.md says what goes where; this file enforces what a test can.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { brokenLinks, headingAnchors, overBudget, relativeLinks, tableCommands, usageCommands, wordCount } from './support/docs.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const topics = readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md')).sort().map((name) => `docs/${name}`);
const files = Object.fromEntries(['README.md', 'AGENTS.md', ...topics].map((path) => [path, read(path)]));

// The word limits. They change only when the owner decides (AGENTS.md).
const README_WORDS = 800;
const TOPIC_WORDS = 2500;
const limitOf = (file) => (file.startsWith('docs/') ? TOPIC_WORDS : README_WORDS);

test('docs: the README and every topic file stay within their word limit', () => {
  assert.ok(topics.length > 0);
  assert.deepEqual(overBudget(files, limitOf), []);
});

test('docs: every relative link leads to a file that exists and to a heading it has', () => {
  assert.deepEqual(brokenLinks(files, (path) => existsSync(join(root, path))), []);
});

test('docs: the README command table names exactly the commands the CLI accepts', async () => {
  const err = [];
  const code = await main(['no-such-command'], { err: (line) => err.push(line), out: () => {} });
  assert.equal(code, 2);
  const accepted = usageCommands(err.filter((line) => line.includes('agent-pipeline-gate')));
  assert.ok(accepted.length >= 10);
  assert.equal(new Set(accepted).size, accepted.length);
  assert.deepEqual([...tableCommands(files['README.md'])].sort(), [...accepted].sort());
});

// The checks themselves, on small texts: each must report what it is there to find.
test('docs checks: a file over its limit is named with its count and its limit', () => {
  assert.equal(wordCount('one  two\nthree\n'), 3);
  const found = overBudget({ 'README.md': 'a b c', 'docs/x.md': 'a b c' }, (file) => (file === 'README.md' ? 2 : 3));
  assert.deepEqual(found, ['README.md: 3 words, limit 2']);
});

test('docs checks: a link to a missing file or a missing heading is named; links in code fences and web links are not read', () => {
  const sample = {
    'README.md': '# Kit\n\n[a](docs/a.md) [b](docs/a.md#run-it) [c](docs/a.md#gone) [d](docs/none.md) [e](#kit) [f](#nope) [g](https://example.invalid/x)\n\n```sh\n[h](docs/none.md)\n```\n[i](src/cli.js)\n',
    'docs/a.md': '# A\n\n## Run it\n\n[up](../README.md#kit) [bad](../README.md#a) [src](../src/cli.js) [self](#run-it)\n',
  };
  const exists = (path) => Object.hasOwn(sample, path) || path === 'src/cli.js';
  assert.deepEqual(brokenLinks(sample, exists), [
    'README.md: docs/a.md#gone', 'README.md: docs/none.md', 'README.md: #nope', 'docs/a.md: ../README.md#a',
  ]);
  assert.deepEqual(relativeLinks('[x](a.md) [y](mailto:a@b.invalid)'), ['a.md']);
});

test('docs checks: heading anchors follow GitHub: punctuation dropped, a repeated heading numbered, fenced lines skipped', () => {
  const anchors = headingAnchors('# The `merge` command: what it does\n## Notes\n## Notes\n```\n# not a heading\n```\n');
  assert.deepEqual([...anchors], ['the-merge-command-what-it-does', 'notes', 'notes-1']);
});

test('docs checks: the command table and the usage text are read by name', () => {
  assert.deepEqual(tableCommands('## Commands\n\n| Command | What |\n| --- | --- |\n| `tend` | x |\n| `check-paths` | y |\n\n## Next\n\n| `pick` | z |\n'), ['tend', 'check-paths']);
  assert.deepEqual(usageCommands(['usage: agent-pipeline-gate evaluate --repo X', '       agent-pipeline-gate hook --repo-dir DIR']), ['evaluate', 'hook']);
});
