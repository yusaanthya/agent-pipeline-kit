import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitLines, matchLine, changedLines, evaluateContentRules, contentTargets,
} from '../../src/core/content.js';
import { CONTENT_MAX_BYTES } from '../../src/core/constants.js';
import { baselineManifest, file, addedFile } from '../support/baseline.js';

// L1: splitLines.
const splitRows = [
  { name: 'two lines, no final newline', text: 'a\nb', expected: ['a', 'b'] },
  { name: 'a final newline adds no phantom line', text: 'a\nb\n', expected: ['a', 'b'] },
  { name: 'an empty file has no lines', text: '', expected: [] },
  { name: 'CRLF loses its carriage return', text: 'a\r\nb', expected: ['a', 'b'] },
  { name: 'a lone carriage return in the middle stays', text: 'a\rb', expected: ['a\rb'] },
  { name: 'blank lines are lines', text: 'a\n\nb', expected: ['a', '', 'b'] },
  { name: 'a trailing blank line counts', text: 'a\n\n', expected: ['a', ''] },
  { name: 'one newline is one empty line', text: '\n', expected: [''] },
  { name: 'only one trailing carriage return is dropped', text: 'a\r\r\nb', expected: ['a\r', 'b'] },
  { name: 'a final line without a newline loses a trailing carriage return', text: 'a\r', expected: ['a'] },
];
for (const row of splitRows) {
  test(`L1 splitLines: ${row.name}`, () => {
    assert.deepEqual(splitLines(row.text), row.expected);
  });
}

// L2: matchLine.
const matchRowsL2 = [
  { pattern: 'Status:', line: 'x Status: y', expected: true },
  { pattern: 'Status:', line: 'Status: y', expected: true },
  { pattern: 'Status:', line: 'status: y', expected: false },
  { pattern: '^Status:', line: 'Status: x', expected: true },
  { pattern: '^Status:', line: ' Status: x', expected: false },
  { pattern: '^Status:', line: 'a Status: x', expected: false },
  { pattern: 'x$', line: 'abx', expected: true },
  { pattern: 'x$', line: 'xa', expected: false },
  { pattern: '^x$', line: 'x', expected: true },
  { pattern: '^x$', line: 'xx', expected: false },
  { pattern: '^x$', line: ' x', expected: false },
  { pattern: 'a.c', line: 'abc', expected: false },
  { pattern: 'a.c', line: 'a.c', expected: true },
  { pattern: 'a*', line: 'aaa', expected: false },
  { pattern: 'a*', line: 'a*', expected: true },
  { pattern: 'a\\b', line: 'a\\b', expected: true },
  { pattern: 'a\\b', line: 'ab', expected: false },
  { pattern: '^^', line: '^x', expected: true },
  { pattern: '^^', line: 'x', expected: false },
  { pattern: '$$', line: 'x$', expected: true },
  { pattern: 'a^b', line: 'a^b', expected: true },
];
for (const row of matchRowsL2) {
  test(`L2 matchLine ${JSON.stringify(row.pattern)} against ${JSON.stringify(row.line)}`, () => {
    assert.equal(matchLine(row.pattern, row.line), row.expected);
  });
}

// L3 and L4: changedLines.
const P = '^Status:';
const changedRows = [
  { name: 'L3 a matching line added', base: 'a\n', head: 'a\nStatus: x\n', expected: true },
  { name: 'L3 a matching line removed', base: 'a\nStatus: x\n', head: 'a\n', expected: true },
  { name: 'L3 a matching line edited', base: 'Status: a\n', head: 'Status: b\n', expected: true },
  { name: 'L3 a matching line moved only', base: 'Status: a\nx\n', head: 'x\nStatus: a\n', expected: false },
  { name: 'L3 a matching line duplicated, 1 to 2', base: 'Status: a\n', head: 'Status: a\nStatus: a\n', expected: true },
  { name: 'L3 a matching line deduplicated, 2 to 1', base: 'Status: a\nStatus: a\n', head: 'Status: a\n', expected: true },
  { name: 'L3 no matching line on either side', base: 'a\n', head: 'b\n', expected: false },
  { name: 'L3 identical files', base: 'Status: a\nx\n', head: 'Status: a\nx\n', expected: false },
  { name: 'L3 carriage returns are not part of the line', base: 'Status: a\r\n', head: 'Status: a\n', expected: false },
  { name: 'L3 a non-matching line changes beside a matching one', base: 'Status: a\nx\n', head: 'Status: a\ny\n', expected: false },
  { name: 'L4 base absent, head has a matching line', base: null, head: 'Status: x\n', expected: true },
  { name: 'L4 base absent, head has none', base: null, head: 'x\n', expected: false },
  { name: 'L4 head absent, base has a matching line', base: 'Status: x\n', head: null, expected: true },
  { name: 'L4 head absent, base has none', base: 'x\n', head: null, expected: false },
  { name: 'L4 both absent', base: null, head: null, expected: false },
  { name: 'L4 an empty head against a matching base', base: 'Status: x\n', head: '', expected: true },
];
for (const row of changedRows) {
  test(`${row.name}`, () => {
    assert.equal(changedLines(P, row.base, row.head), row.expected);
  });
}

// Rules, through evaluateContentRules.
const enc = (text) => new TextEncoder().encode(text);
const present = (text) => { const bytes = enc(text); return { state: 'present', size: bytes.length, bytes }; };
const presentBytes = (bytes) => ({ state: 'present', size: bytes.length, bytes: Uint8Array.from(bytes) });
const absent = { state: 'absent' };
const overCap = { state: 'present', size: CONTENT_MAX_BYTES + 1, bytes: null };
const deleted = (path) => file(path, { status: 'D', headMode: null, headHasNul: null });
const manifestWith = (rules) => ({ ...baselineManifest(), content_rules: rules });
const hold = (code, path, word) => ({ verdict: 'hold:owner', code, detail: `${path}: ${word}` });
const missing = (path) => ({ verdict: 'blocked:input', code: 'content-missing', detail: path });
const sides = (f, base, head) => ({ [f.path]: {
  base: base === undefined ? (f.status === 'A' ? absent : present('')) : (typeof base === 'string' ? present(base) : base),
  head: head === undefined ? (f.status === 'D' ? absent : present('')) : (typeof head === 'string' ? present(head) : head),
} });
const evalOne = (rules, f, base, head) => evaluateContentRules(manifestWith(rules), [f], sides(f, base, head));

// Every reason of every row below is checked against the closed vocabulary: a
// reason names a path and one word, and never a line or other file text.
const WORDS = ['added', 'deleted', 'line-changed', 'unreadable'];
const SENTINEL = 'ZZ-SECRET-LINE-ZZ';
function checkVocabulary(reasons, f) {
  for (const reason of reasons) {
    if (reason.code === 'content-missing') {
      assert.deepEqual(reason, missing(f.path));
      continue;
    }
    assert.equal(reason.verdict, 'hold:owner');
    assert.ok(['rule-add-delete', 'rule-line-change'].includes(reason.code), reason.code);
    assert.ok(reason.detail.startsWith(`${f.path}: `), reason.detail);
    assert.ok(WORDS.includes(reason.detail.slice(f.path.length + 2)), reason.detail);
    assert.deepEqual(Object.keys(reason).sort(), ['code', 'detail', 'verdict']);
  }
}
function run(name, rules, f, base, head, expected) {
  test(name, () => {
    const reasons = evalOne(rules, f, base, head);
    assert.deepEqual(reasons, expected);
    checkVocabulary(reasons, f);
  });
}

// A1 to A3: hold_on_add_delete.
const AD = { hold_on_add_delete: ['docs/**'] };
test('A1 hold_on_add_delete reads no contents', () => {
  assert.deepEqual(evaluateContentRules(manifestWith(AD), [addedFile('docs/a.md')], undefined), [hold('rule-add-delete', 'docs/a.md', 'added')]);
});
run('A1 added under the glob', AD, addedFile('docs/a.md'), undefined, undefined, [hold('rule-add-delete', 'docs/a.md', 'added')]);
run('A1 deleted under the glob', AD, deleted('docs/a.md'), undefined, undefined, [hold('rule-add-delete', 'docs/a.md', 'deleted')]);
run('A1 modified under the glob', AD, file('docs/a.md'), undefined, undefined, []);
run('A1 added outside the glob', AD, addedFile('src/a.md'), undefined, undefined, []);
run('A1 glob matched in a different case', AD, addedFile('Docs/A.md'), undefined, undefined, [hold('rule-add-delete', 'Docs/A.md', 'added')]);
run('A3 a type change is not evaluated', AD, file('docs/a.md', { status: 'T' }), undefined, undefined, []);
run('A3 an added executable is not evaluated by a content rule', AD, addedFile('docs/a.md', { headMode: '100755', headHasNul: null }), undefined, undefined, []);
run('A1 two rules matching one entry give two reasons in array order', { hold_on_add_delete: ['docs/**', '**/*.md'] },
  addedFile('docs/a.md'), undefined, undefined, [hold('rule-add-delete', 'docs/a.md', 'added'), hold('rule-add-delete', 'docs/a.md', 'added')]);
test('A2 a rename inside the glob holds twice, in diff order', () => {
  const files = [deleted('docs/a.md'), addedFile('docs/b.md')];
  assert.deepEqual(evaluateContentRules(manifestWith(AD), files, {}), [
    hold('rule-add-delete', 'docs/a.md', 'deleted'), hold('rule-add-delete', 'docs/b.md', 'added'),
  ]);
});
test('A2 a rename out of the glob holds once', () => {
  assert.deepEqual(evaluateContentRules(manifestWith(AD), [deleted('docs/a.md'), addedFile('src/b.md')], {}), [hold('rule-add-delete', 'docs/a.md', 'deleted')]);
});
test('A2 a rename into the glob holds once', () => {
  assert.deepEqual(evaluateContentRules(manifestWith(AD), [deleted('src/a.md'), addedFile('docs/b.md')], {}), [hold('rule-add-delete', 'docs/b.md', 'added')]);
});

// N1 and N2: hold_on_line_change.
const LC = { hold_on_line_change: [{ glob: 'docs/**', pattern: '^Status:' }] };
const doc = file('docs/s.md');
const lineRows = [
  ['a matching line added', 'a\n', 'a\nStatus: x\n', true],
  ['a matching line removed', 'a\nStatus: x\n', 'a\n', true],
  ['a matching line edited', 'Status: a\n', 'Status: b\n', true],
  ['a matching line moved only', 'Status: a\nx\n', 'x\nStatus: a\n', false],
  ['a matching line duplicated', 'Status: a\n', 'Status: a\nStatus: a\n', true],
  ['a matching line deduplicated', 'Status: a\nStatus: a\n', 'Status: a\n', true],
  ['no matching line', 'a\n', 'b\n', false],
  ['identical files', 'Status: a\n', 'Status: a\n', false],
];
for (const [name, base, head, changed] of lineRows) {
  run(`N1 ${name}`, LC, doc, base, head, changed ? [hold('rule-line-change', 'docs/s.md', 'line-changed')] : []);
}
run('N1 an added file contributes every head line', LC, addedFile('docs/s.md'), undefined, 'x\nStatus: new\n', [hold('rule-line-change', 'docs/s.md', 'line-changed')]);
run('N1 an added file without a matching line', LC, addedFile('docs/s.md'), undefined, 'x\n', []);
run('N1 a deleted file contributes every base line', LC, deleted('docs/s.md'), 'Status: old\n', undefined, [hold('rule-line-change', 'docs/s.md', 'line-changed')]);
run('N1 a file outside the glob is not read', LC, file('src/s.md'), 'a\n', 'Status: x\n', []);
run('N1 a type change is not evaluated', LC, file('docs/s.md', { status: 'T' }), 'a\n', 'Status: x\n', []);
run('N1 two rules over one file give a reason per rule', {
  hold_on_line_change: [{ glob: 'docs/**', pattern: '^Status:' }, { glob: '**/*.md', pattern: 'Date:' }, { glob: 'docs/**', pattern: 'Owner:' }],
}, doc, 'Status: a\nDate: 1\nOwner: me\n', 'Status: b\nDate: 2\nOwner: me\n', [
  hold('rule-line-change', 'docs/s.md', 'line-changed'), hold('rule-line-change', 'docs/s.md', 'line-changed'),
]);
const unreadable = [
  ['a blob over the cap', overCap],
  ['invalid UTF-8', presentBytes([0x53, 0xff, 0x3a])],
  ['a truncated UTF-8 sequence', presentBytes([0x53, 0xe2, 0x82])],
  ['a NUL byte', presentBytes([0x53, 0x00, 0x3a])],
  ['a blob over the cap with bytes supplied anyway', { state: 'present', size: CONTENT_MAX_BYTES + 1, bytes: new Uint8Array(CONTENT_MAX_BYTES + 1).fill(0x61) }],
];
for (const [name, side] of unreadable) {
  run(`N2 ${name} at the head`, LC, doc, 'Status: a\n', side, [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
  run(`N2 ${name} at the base`, LC, doc, side, 'Status: a\n', [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
}
run('N2 a blob of exactly the cap is readable', LC, doc, 'Status: a\n', (() => {
  const bytes = new Uint8Array(CONTENT_MAX_BYTES).fill(0x61);
  bytes.set(enc('Status: a\n'));
  return { state: 'present', size: bytes.length, bytes };
})(), []);

// B3: a leading U+FEFF; B5: not at the start.
run('B3 a head whose first line is U+FEFF then a matching line', LC, doc, 'Status: a\n', '﻿Status: x\n', [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
run('B3 the same on the base side only', LC, doc, '﻿Status: x\n', 'Status: x\n', [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
run('B3 an added file with a leading U+FEFF', LC, addedFile('docs/s.md'), undefined, '﻿x\n', [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
run('B5 a U+FEFF inside a line is evaluated as text (line change)', LC, doc, 'x\nStatus: 1\n', 'x\nStatus: ﻿1\n', [hold('rule-line-change', 'docs/s.md', 'line-changed')]);
run('B5 a U+FEFF inside a line is evaluated as text (no change)', LC, doc, 'x\nStatus: ﻿1\n', 'x\nStatus: ﻿1\n', []);
run('B5 a U+FEFF on a later line is evaluated as text', LC, doc, 'x\n﻿y\n', 'x\n﻿z\n', []);

// Order of reasons for one entry: the types, then the rules of a type in array order.
test('reasons of one entry follow the order of the types, then the manifest order', () => {
  const rules = {
    hold_on_line_change: [{ glob: 'docs/**', pattern: 'Date:' }, { glob: 'docs/**', pattern: '^Status:' }],
    hold_on_add_delete: ['docs/**'],
  };
  const f = addedFile('docs/a.md');
  const reasons = evalOne(rules, f, undefined, '---\nStatus: x\nDate: y\n---\n');
  assert.deepEqual(reasons, [
    hold('rule-add-delete', 'docs/a.md', 'added'),
    hold('rule-line-change', 'docs/a.md', 'line-changed'),
    hold('rule-line-change', 'docs/a.md', 'line-changed'),
  ]);
});
test('entries are evaluated in the order given', () => {
  const files = [addedFile('docs/z.md'), deleted('docs/a.md'), addedFile('docs/m.md')];
  assert.deepEqual(evaluateContentRules(manifestWith(AD), files, {}).map((r) => r.detail), [
    'docs/z.md: added', 'docs/a.md: deleted', 'docs/m.md: added',
  ]);
});
test('no content_rules, or empty rule lists, give no reasons and need no contents', () => {
  const files = [addedFile('docs/a.md'), deleted('docs/b.md'), file('docs/c.md')];
  assert.deepEqual(evaluateContentRules(baselineManifest(), files, undefined), []);
  assert.deepEqual(evaluateContentRules(manifestWith({}), files, undefined), []);
  assert.deepEqual(evaluateContentRules(manifestWith({
    hold_on_add_delete: [], hold_on_line_change: [],
  }), files, undefined), []);
});

// X1: contentTargets.
test('X1 contentTargets lists matching A, M and D entries in diff order', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] });
  const files = [addedFile('docs/a.md'), file('docs/b.md'), deleted('docs/c.md'), file('src/d.md')];
  assert.deepEqual(contentTargets(m, files), ['docs/a.md', 'docs/b.md', 'docs/c.md']);
});
test('X1 a path matched by two rules is listed once', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }, { glob: '**/*.md', pattern: 'y' }] });
  assert.deepEqual(contentTargets(m, [file('docs/a.md')]), ['docs/a.md']);
});
test('X1 a type change is excluded, whatever its head mode', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] });
  const files = [file('docs/a.md', { status: 'T' }), file('docs/b.md', { status: 'T', headMode: '120000', headHasNul: null }), file('docs/ok.md')];
  assert.deepEqual(contentTargets(m, files), ['docs/ok.md']);
});
test('X1 a head mode other than 100644 is excluded, for A and M', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] });
  const files = [];
  for (const mode of ['100755', '120000', '160000']) {
    files.push(addedFile(`docs/a-${mode}.md`, { headMode: mode, headHasNul: null }));
    files.push(file(`docs/m-${mode}.md`, { headMode: mode, headHasNul: null }));
  }
  files.push(file('docs/ok.md'));
  assert.deepEqual(contentTargets(m, files), ['docs/ok.md']);
});
test('X1 a deleted entry is a target even when its base mode was not 100644', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] });
  assert.deepEqual(contentTargets(m, [file('docs/a.md', { status: 'D', baseMode: '120000', headMode: null, headHasNul: null })]), ['docs/a.md']);
});
test('X1 a type 1 glob only, no rules and empty rules give no targets', () => {
  const files = [addedFile('docs/a.md'), file('docs/b.md')];
  assert.deepEqual(contentTargets(manifestWith(AD), files), []);
  assert.deepEqual(contentTargets(baselineManifest(), files), []);
  assert.deepEqual(contentTargets(manifestWith({}), files), []);
  assert.deepEqual(contentTargets(manifestWith({ hold_on_line_change: [] }), files), []);
});
test('X1 a glob matches in any case', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'Docs/**', pattern: 'x' }] });
  assert.deepEqual(contentTargets(m, [file('docs/A.json')]), ['docs/A.json']);
});

// X2: content-missing.
const all = { hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] };
const missingRows = [
  ['contents absent altogether', file('docs/a.md'), undefined],
  ['a target missing from contents', file('docs/a.md'), {}],
  ['the base side absent for M', file('docs/a.md'), { 'docs/a.md': { base: absent, head: present('x') } }],
  ['the head side absent for M', file('docs/a.md'), { 'docs/a.md': { base: present('x'), head: absent } }],
  ['the head side absent for A', addedFile('docs/a.md'), { 'docs/a.md': { base: absent, head: absent } }],
  ['the base side present for A', addedFile('docs/a.md'), { 'docs/a.md': { base: present('x'), head: present('x') } }],
  ['the head side present for D', deleted('docs/a.md'), { 'docs/a.md': { base: present('x'), head: present('x') } }],
  ['the base side absent for D', deleted('docs/a.md'), { 'docs/a.md': { base: absent, head: absent } }],
  ['a side without a state', file('docs/a.md'), { 'docs/a.md': { base: {}, head: present('x') } }],
  ['a side that is not an object', file('docs/a.md'), { 'docs/a.md': { base: null, head: present('x') } }],
  ['an entry without sides', file('docs/a.md'), { 'docs/a.md': {} }],
  ['bytes missing for a blob under the cap', file('docs/a.md'), { 'docs/a.md': { base: { state: 'present', size: 3, bytes: null }, head: present('x') } }],
  ['a size that does not match the bytes', file('docs/a.md'), { 'docs/a.md': { base: { state: 'present', size: 9, bytes: enc('x') }, head: present('x') } }],
  ['bytes that are not a byte array', file('docs/a.md'), { 'docs/a.md': { base: { state: 'present', size: 1, bytes: 'x' }, head: present('x') } }],
  ['a size that is not a number', file('docs/a.md'), { 'docs/a.md': { base: { state: 'present', size: '1', bytes: enc('x') }, head: present('x') } }],
  ['an unknown status', file('docs/a.md', { status: 'X' }), { 'docs/a.md': { base: present('x'), head: present('x') } }],
];
for (const [name, f, contents] of missingRows) {
  test(`X2 ${name}`, () => {
    assert.deepEqual(evaluateContentRules(manifestWith(all), [f], contents), [missing(f.path)]);
  });
}
test('X2 a path that only exists on the prototype is missing', () => {
  for (const path of ['constructor', 'toString', '__proto__']) {
    const f = file(path);
    assert.deepEqual(evaluateContentRules(manifestWith({ hold_on_line_change: [{ glob: '**', pattern: 'x' }] }), [f], {}), [missing(path)]);
  }
});
test('X2 one content-missing reason per entry, however many rules match it', () => {
  const m = manifestWith({
    hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }, { glob: 'docs/**', pattern: 'y' }],
  });
  assert.deepEqual(evaluateContentRules(m, [file('docs/a.md')], {}), [missing('docs/a.md')]);
});
test('X2 type 1 reasons still appear beside content-missing, before it', () => {
  const m = manifestWith({ hold_on_add_delete: ['docs/**'], hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] });
  assert.deepEqual(evaluateContentRules(m, [addedFile('docs/a.md')], {}), [hold('rule-add-delete', 'docs/a.md', 'added'), missing('docs/a.md')]);
});
test('X2 an entry that is not a target needs no contents', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: '**', pattern: 'x' }] });
  const files = [file('a', { status: 'T' }), addedFile('b', { headMode: '100755', headHasNul: null }), file('c', { headMode: '120000', headHasNul: null })];
  assert.deepEqual(evaluateContentRules(m, files, undefined), []);
});
test('X2 an entry outside every glob needs no contents', () => {
  assert.deepEqual(evaluateContentRules(manifestWith(all), [file('src/a.md')], undefined), []);
});
test('X2 a malformed side does not hide a reason of another entry', () => {
  const files = [file('docs/a.md'), file('docs/b.md')];
  const contents = { 'docs/b.md': { base: present('x\n'), head: present('') } };
  assert.deepEqual(evaluateContentRules(manifestWith(all), files, contents), [missing('docs/a.md'), hold('rule-line-change', 'docs/b.md', 'line-changed')]);
});

// X3: no reason carries file text, for any rule and any outcome.
test('X3 no reason contains the text of a file or a line', () => {
  const m = manifestWith({
    hold_on_add_delete: ['docs/**'],
    hold_on_line_change: [{ glob: 'docs/**', pattern: SENTINEL }],
  });
  const variants = [
    [file('docs/a.md'), `${SENTINEL}\n`, 'x\n'],
    [file('docs/b.json'), `{"${SENTINEL}":1}`, `{"${SENTINEL}":2}`],
    [file('docs/c.json'), `{"${SENTINEL}":1,"${SENTINEL}":2}`, `{"${SENTINEL}":2}`],
    [file('docs/d.md'), `---\n${SENTINEL}: 1\n---\n`, `---\n${SENTINEL}: 2\n---\n`],
    [file('docs/e.md'), `---\n${SENTINEL}: 1\n---\n`, `---\n"${SENTINEL}": 2\n---\n`],
    [addedFile('docs/f.md'), undefined, `---\n${SENTINEL}: 1\n---\n${SENTINEL}\n`],
    [deleted('docs/g.json'), `{"${SENTINEL}":1}`, undefined],
    [file('docs/h.md'), presentBytes([...enc(SENTINEL), 0xff]), 'x'],
  ];
  let seen = 0;
  for (const [f, base, head] of variants) {
    const reasons = evaluateContentRules(m, [f], sides(f, base, head));
    assert.ok(reasons.length > 0, f.path);
    assert.ok(!JSON.stringify(reasons).includes(SENTINEL), f.path);
    checkVocabulary(reasons, f);
    seen += reasons.length;
  }
  assert.ok(seen >= variants.length);
});

// Purity: neither the inputs nor repeated calls differ.
test('evaluateContentRules does not mutate its inputs and is deterministic', () => {
  const m = manifestWith({ hold_on_line_change: [{ glob: 'docs/**', pattern: 'x' }] });
  const files = [file('docs/a.json'), addedFile('docs/b.json')];
  const contents = { ...sides(files[0], '{"x":1}', '{"x":2}'), ...sides(files[1], undefined, '{"x":2}') };
  const copy = structuredClone({ m, files, contents });
  const first = evaluateContentRules(m, files, contents);
  const second = evaluateContentRules(m, files, contents);
  assert.deepEqual(first, second);
  assert.deepEqual({ m, files, contents }, copy);
});

const titleBase = 'Title\nStatus: draft\n';
run('hold_on_line_change rejects a lone CR hiding a guarded line in the head', LC, doc,
  titleBase, 'Title\rStatus: approved\nStatus: draft\n', [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
run('hold_on_line_change rejects a Unicode line separator hiding a guarded line in the base', LC, doc,
  'Title\u2028Status: approved\nStatus: draft\n', titleBase, [hold('rule-line-change', 'docs/s.md', 'unreadable')]);
run('hold_on_line_change evaluates CRLF lines', LC, doc, 'Status: a\r\n', 'Status: b\r\n',
  [hold('rule-line-change', 'docs/s.md', 'line-changed')]);
