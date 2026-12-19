// The documentation's own checks: length, links, the command table and the README diagram.
// AGENTS.md says what goes where; this file enforces what a test can.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS } from '../src/cli.js';
import { MANIFEST_PATH } from '../src/collect/collect.js';
import { QUEUE_BRANCH, QUEUE_DIR, REPORT_DIR } from '../src/core/constants.js';
import {
  brokenLinks, diagramNames, fencedBlocks, headingAnchors, overBudget, relativeLinks, snippetDifferences, tableCommands,
  unknownDiagramNames, wordCount,
} from './support/docs.js';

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

test('docs: the README command table names exactly the commands the CLI accepts', () => {
  const accepted = Object.keys(COMMANDS);
  assert.ok(accepted.length >= 7);
  assert.deepEqual([...tableCommands(files['README.md'])].sort(), [...accepted].sort());
});

// What the code calls the things the README diagram may name.
const known = {
  paths: [MANIFEST_PATH, QUEUE_DIR, REPORT_DIR],
  isQueueBranch: (name) => QUEUE_BRANCH.test(name),
  commands: Object.keys(COMMANDS),
};

test('docs: the README diagram names the paths, the branch prefix and the commands the code has', () => {
  const diagrams = fencedBlocks(files['README.md'], 'mermaid');
  assert.equal(diagrams.length, 1);
  const names = diagramNames(diagrams[0]);
  assert.deepEqual(unknownDiagramNames(names, known), []);
  // The diagram must name each kind, so that a rewrite cannot leave this check with nothing to compare.
  assert.ok(names.paths.includes(MANIFEST_PATH) && names.paths.includes(QUEUE_DIR), JSON.stringify(names.paths));
  assert.ok(names.branchPrefixes.length > 0 && names.commands.length > 0, JSON.stringify(names));
});

test('docs: the manifest snippet in the README pins a kit commit and agrees with the example manifest', () => {
  const snippets = fencedBlocks(files['README.md'], 'json');
  assert.equal(snippets.length, 1);
  const snippet = JSON.parse(snippets[0]);
  assert.ok(Object.hasOwn(snippet, 'kit'));
  assert.deepEqual(snippetDifferences(snippet, JSON.parse(read('examples/manifest.json'))), []);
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

test('docs checks: the command table is read by name, and only under its heading', () => {
  assert.deepEqual(tableCommands('## Commands\n\n| Command | What |\n| --- | --- |\n| `tend` | x |\n| `check-paths` | y |\n\n## Next\n\n| `pick` | z |\n'), ['tend', 'check-paths']);
});

test('docs checks: a path, a branch prefix or a command a diagram names and the code lacks is named', () => {
  const names = diagramNames('a["Policy<br/>.agent-line/manifest.json"]\nb[".agent-line/queue/<br/>from claude/item-, not agent/item-"]\nc[".agent-line/gone/x.md"]\nd["from claude/task-"]\ne["kit commands: tend, merge, deploy"]');
  assert.deepEqual(names, {
    paths: ['.agent-line/manifest.json', '.agent-line/queue', '.agent-line/gone/x.md'],
    branchPrefixes: ['claude/item-', 'claude/task-'],
    commands: ['tend', 'merge', 'deploy'],
  });
  assert.deepEqual(unknownDiagramNames(names, { paths: ['.agent-line/manifest.json', '.agent-line/queue'], isQueueBranch: (name) => name.startsWith('claude/item-'), commands: ['tend', 'merge'] }), [
    'path: .agent-line/gone/x.md', 'branch prefix: claude/task-', 'command: deploy',
  ]);
  assert.deepEqual(diagramNames('a["no names here"]'), { paths: [], branchPrefixes: [], commands: [] });
});

test('docs checks: fenced blocks are read by language, and a snippet key that differs from the whole is named', () => {
  const text = 'x\n```json\n{"a": 1}\n```\n```sh\nls\n```\n```json\n{"b": [2]}\n```\n';
  assert.deepEqual(fencedBlocks(text, 'json'), ['{"a": 1}', '{"b": [2]}']);
  assert.deepEqual(fencedBlocks(text, 'mermaid'), []);
  assert.deepEqual(snippetDifferences({ a: 1, b: [2], c: 3 }, { a: 1, b: [3] }), ['b', 'c']);
});
