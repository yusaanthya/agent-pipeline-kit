import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseItem, queueLane, readMergeField } from '../../src/core/queue.js';

const rows = [
  { name: 'merge runner', text: '---\nid: sim-1\nmerge: runner\n---\n', expected: { ok: true, value: 'runner' } },
  { name: 'merge owner', text: '---\nmerge: owner\n---\nbody', expected: { ok: true, value: 'owner' } },
  { name: 'extra spaces and tabs', text: '---\nmerge:\t owner \t\n---\n', expected: { ok: true, value: 'owner' } },
  { name: 'no merge line', text: '---\nid: sim-1\n---\n', expected: { ok: true, value: null } },
  { name: 'empty front matter', text: '---\n---\n', expected: { ok: true, value: null } },
  { name: 'a merge line in the body is ignored', text: '---\nid: x\n---\nmerge: owner\n', expected: { ok: true, value: null } },
  { name: 'indented merge line is not a key', text: '---\n  merge: owner\n---\n', expected: { ok: true, value: null } },
  { name: 'unknown value', text: '---\nmerge: maybe\n---\n', expected: { ok: false } },
  { name: 'quoted value', text: '---\nmerge: "owner"\n---\n', expected: { ok: false } },
  { name: 'value with two words', text: '---\nmerge: runner now\n---\n', expected: { ok: false } },
  { name: 'empty value', text: '---\nmerge:\n---\n', expected: { ok: false } },
  { name: 'CRLF front matter', text: '---\r\nmerge: runner\r\n---\r\n', expected: { ok: false } },
  { name: 'CR inside the front matter', text: '---\nid: x\rmerge: runner\n---\n', expected: { ok: false } },
  { name: 'two merge lines', text: '---\nmerge: runner\nmerge: runner\n---\n', expected: { ok: false } },
  { name: 'no closing line', text: '---\nmerge: runner\n', expected: { ok: false } },
  { name: 'no front matter', text: 'merge: runner\n', expected: { ok: false } },
  { name: 'opener with trailing space', text: '--- \nmerge: runner\n---\n', expected: { ok: false } },
  { name: 'byte order mark before the opener', text: '﻿---\nmerge: runner\n---\n', expected: { ok: false } },
  { name: 'empty text', text: '', expected: { ok: false } },
];

for (const row of rows) {
  test(`readMergeField: ${row.name}`, () => {
    assert.deepEqual(readMergeField(row.text), row.expected);
  });
}

// Queue items: what `pick` reads.
const BODY = '## Goal\n\nDo x.\n\n## Acceptance criteria\n\n- x\n\n## Out of scope\n\n- y\n';
const itemText = (front, body = BODY) => `---\n${front}\n---\n${body}`;
const FRONT = 'id: a-b\nstatus: ready\ncreated: 2026-11-16T22:10:00+08:00';

test('parseItem: the minimal item', () => {
  assert.deepEqual(parseItem('a-b.md', itemText(FRONT)), {
    ok: true, item: { id: 'a-b', status: 'ready', created: '2026-11-16T22:10:00+08:00', dependsOn: [], merge: null },
  });
});

test('parseItem: dependsOn as a flow list with quotes, without quotes and empty', () => {
  const rows = [
    ['dependsOn: ["c-d"]', ['c-d']],
    ['dependsOn: [c-d, e1]', ['c-d', 'e1']],
    ['dependsOn: ["c-d", "e1"]', ['c-d', 'e1']],
    ["dependsOn: ['c-d', e1]", ['c-d', 'e1']],
    ['dependsOn: [ c-d ,e1 ]', ['c-d', 'e1']],
    ['dependsOn: []', []],
    ['dependsOn: [ ]', []],
  ];
  for (const [line, expected] of rows) {
    const result = parseItem('a-b.md', itemText(`${FRONT}\n${line}`));
    assert.equal(result.ok, true, line);
    assert.deepEqual(result.item.dependsOn, expected, line);
  }
});

test('parseItem: statuses seen in real files, merge values and other keys', () => {
  for (const status of ['ready', 'done', 'hold', 'needs-art']) {
    assert.equal(parseItem('a-b.md', itemText(FRONT.replace('ready', status))).item.status, status);
  }
  assert.equal(parseItem('a-b.md', itemText(`${FRONT}\nmerge: runner`)).item.merge, 'runner');
  assert.equal(parseItem('a-b.md', itemText(`${FRONT}\nmerge: owner`)).item.merge, 'owner');
  const extra = 'kind: feature\nallowSensitive: []\nallowSensitive2: ["package.json", "x"]\nsomething_else: any text: here';
  assert.equal(parseItem('a-b.md', itemText(`${FRONT}\n${extra}`)).ok, true);
});

test('parseItem: created in UTC, with an offset and with fractions is valid', () => {
  for (const created of ['2026-11-16T14:10:00Z', '2026-11-16T22:10+08:00', '2026-11-16T14:10:00.5Z']) {
    assert.equal(parseItem('a-b.md', itemText(FRONT.replace('2026-11-16T22:10:00+08:00', created))).ok, true, created);
  }
});

const invalidItems = [
  ['the file name differs from the id', 'x.md', itemText(FRONT)],
  ['no opening line', 'a-b.md', `${FRONT}\n---\n${BODY}`],
  ['no closing line', 'a-b.md', `---\n${FRONT}\n${BODY}`],
  ['a carriage return in the front matter', 'a-b.md', itemText(FRONT.replace('\n', '\r\n'))],
  ['a front matter line that is not a key', 'a-b.md', itemText(`${FRONT}\n  indented: x`)],
  ['a repeated key', 'a-b.md', itemText(`${FRONT}\nstatus: ready`)],
  ['no id', 'a-b.md', itemText(FRONT.replace('id: a-b\n', ''))],
  ['an uppercase id', 'A-b.md', itemText(FRONT.replace('a-b', 'A-b'))],
  ['an id with an empty group', 'a--b.md', itemText(FRONT.replace('a-b', 'a--b'))],
  ['an id that ends with a hyphen', 'a-.md', itemText(FRONT.replace('a-b', 'a-'))],
  ['a quoted id', 'a-b.md', itemText(FRONT.replace('id: a-b', 'id: "a-b"'))],
  ['no status', 'a-b.md', itemText(FRONT.replace('status: ready\n', ''))],
  ['a status of two words', 'a-b.md', itemText(FRONT.replace('ready', 'ready now'))],
  ['an uppercase status', 'a-b.md', itemText(FRONT.replace('ready', 'Ready'))],
  ['a status with an empty hyphen group', 'a-b.md', itemText(FRONT.replace('ready', 'needs--art'))],
  ['a status with a digit', 'a-b.md', itemText(FRONT.replace('ready', 'needs-art2'))],
  ['no created', 'a-b.md', itemText(FRONT.replace('\ncreated: 2026-11-16T22:10:00+08:00', ''))],
  ['created without a time', 'a-b.md', itemText(FRONT.replace('2026-11-16T22:10:00+08:00', '2026-11-16'))],
  ['created without a zone', 'a-b.md', itemText(FRONT.replace('2026-11-16T22:10:00+08:00', '2026-11-16T22:10:00'))],
  ['created that is not a date', 'a-b.md', itemText(FRONT.replace('2026-11-16T22:10:00+08:00', '2026-13-45T22:10:00Z'))],
  ['dependsOn that is not a flow list', 'a-b.md', itemText(`${FRONT}\ndependsOn: c-d`)],
  ['dependsOn with an empty entry', 'a-b.md', itemText(`${FRONT}\ndependsOn: [c-d, ]`)],
  ['dependsOn with an invalid id', 'a-b.md', itemText(`${FRONT}\ndependsOn: [C-d]`)],
  ['dependsOn with unbalanced quotes', 'a-b.md', itemText(`${FRONT}\ndependsOn: ["c-d]`)],
  ['dependsOn as a block list', 'a-b.md', itemText(`${FRONT}\ndependsOn:\n  - c-d`)],
  ['an unknown merge value', 'a-b.md', itemText(`${FRONT}\nmerge: maybe`)],
  ['an empty merge value', 'a-b.md', itemText(`${FRONT}\nmerge:`)],
  ['a missing heading', 'a-b.md', itemText(FRONT, BODY.replace('## Out of scope', 'Out of scope'))],
  ['a repeated heading', 'a-b.md', itemText(FRONT, `${BODY}## Goal\n`)],
  ['an extra heading', 'a-b.md', itemText(FRONT, `${BODY}## Notes\n`)],
  ['a heading with a trailing space', 'a-b.md', itemText(FRONT, BODY.replace('## Goal', '## Goal '))],
  ['an empty text', 'a-b.md', ''],
];

for (const [name, file, text] of invalidItems) {
  test(`parseItem rejects: ${name}`, () => {
    const result = parseItem(file, text);
    assert.equal(result.ok, false);
    assert.equal(typeof result.error, 'string');
  });
}

test('parseItem: headings in another order and ### headings in the body are valid', () => {
  const body = '## Out of scope\n\n## Goal\n\n### Detail\n\n## Acceptance criteria\n';
  assert.equal(parseItem('a-b.md', itemText(FRONT, body)).ok, true);
});

// The queue lane of a manifest, for `tend` and `pick`.
const laneManifest = (lanes) => JSON.stringify({
  schema: 1, kit: 'a'.repeat(40), checks: ['check'], codex_clean: 'no_blocking', hold_paths: [], lanes,
});
const queue = { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'auto', strong_review: [] }, max_changed_lines: null, marker: 'Auto-Merged-By: r' };

test('queueLane: the queue lane of a valid manifest', () => {
  assert.deepEqual(queueLane(laneManifest({ runner: queue })), { ok: true, name: 'runner', lane: queue });
});

test('queueLane: a missing or invalid manifest, or one without a queue lane, is an error', () => {
  assert.deepEqual(queueLane(null), { ok: false, error: 'manifest-missing', detail: 'the manifest file does not exist' });
  assert.equal(queueLane('{').error, 'manifest-json');
  assert.equal(queueLane('{}').error, 'manifest-invalid');
  assert.deepEqual(queueLane(laneManifest({ nightly: { ...queue, kind: 'caller' } })), { ok: false, error: 'no-queue-lane', detail: 'the manifest has no queue lane' });
});
