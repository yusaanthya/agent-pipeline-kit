import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseManifest } from '../../src/core/manifest.js';

const valid = () => ({
  schema: 1,
  kit: 'a'.repeat(40),
  checks: ['check'],
  codex_clean: 'no_blocking',
  hold_paths: ['docs/private/**'],
  lanes: {
    runner: {
      kind: 'queue',
      base: 'main',
      auto_merge: true,
      tier: { default: 'hold', auto: ['src/**'] },
      marker: 'Auto-Merged-By: test-runner',
    },
  },
});

const change = (fn) => { const m = valid(); fn(m); return m; };

const readExample = () => readFileSync(new URL('../../examples/manifest.json', import.meta.url), 'utf8');

test('the example manifest is valid', () => {
  const result = parseManifest(readExample());
  assert.deepEqual(result.ok === false ? result.errors : [], []);
  assert.equal(result.ok, true);
});

test('a valid manifest parses and keeps its values', () => {
  const result = parseManifest(JSON.stringify(valid()));
  assert.equal(result.ok, true);
  assert.deepEqual(result.manifest, valid());
});

test('freeze_while_open is accepted', () => {
  const m = change((x) => { x.lanes.runner.freeze_while_open = { head: 'preview', base: 'main' }; });
  assert.equal(parseManifest(JSON.stringify(m)).ok, true);
});

test('null text is manifest-missing', () => {
  const result = parseManifest(null);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'manifest-missing');
});

test('text that is not JSON is manifest-json', () => {
  for (const text of ['', '{', 'not json', '﻿{}']) {
    const result = parseManifest(text);
    assert.equal(result.ok, false, text);
    assert.equal(result.code, 'manifest-json', text);
  }
});

test('JSON that is not an object is manifest-invalid', () => {
  for (const text of ['[]', 'null', '"x"', '1']) {
    const result = parseManifest(text);
    assert.equal(result.ok, false, text);
    assert.equal(result.code, 'manifest-invalid', text);
  }
});

const invalid = [
  { name: 'wrong schema', fn: (m) => { m.schema = 2; } },
  { name: 'schema as string', fn: (m) => { m.schema = '1'; } },
  { name: 'short kit', fn: (m) => { m.kit = 'a'.repeat(39); } },
  { name: 'uppercase kit', fn: (m) => { m.kit = 'A'.repeat(40); } },
  { name: 'non-hex kit', fn: (m) => { m.kit = 'g'.repeat(40); } },
  { name: 'empty checks', fn: (m) => { m.checks = []; } },
  { name: 'checks other string', fn: (m) => { m.checks = 'all'; } },
  { name: 'checks "none"', fn: (m) => { m.checks = 'none'; } },
  { name: 'checks with an empty name', fn: (m) => { m.checks = ['']; } },
  { name: 'checks with a non-string', fn: (m) => { m.checks = [1]; } },
  { name: 'unknown codex_clean', fn: (m) => { m.codex_clean = 'strict'; } },
  { name: 'codex_clean no_findings', fn: (m) => { m.codex_clean = 'no_findings'; } },
  { name: 'invalid hold pattern', fn: (m) => { m.hold_paths = ['a?b']; } },
  { name: 'hold_paths not an array', fn: (m) => { m.hold_paths = 'docs/**'; } },
  { name: 'no lanes', fn: (m) => { m.lanes = {}; } },
  { name: 'two queue lanes', fn: (m) => { m.lanes.nightly = { ...m.lanes.runner }; } },
  { name: 'bad lane name (uppercase)', fn: (m) => { m.lanes.Runner = m.lanes.runner; delete m.lanes.runner; } },
  { name: 'bad lane name (leading digit)', fn: (m) => { m.lanes['1x'] = m.lanes.runner; delete m.lanes.runner; } },
  { name: 'unknown kind', fn: (m) => { m.lanes.runner.kind = 'interactive'; } },
  { name: 'kind caller', fn: (m) => { m.lanes.runner.kind = 'caller'; } },
  { name: 'missing tier.auto', fn: (m) => { delete m.lanes.runner.tier.auto; } },
  { name: 'unknown tier.default', fn: (m) => { m.lanes.runner.tier.default = 'maybe'; } },
  { name: 'tier.default auto', fn: (m) => { m.lanes.runner.tier = { default: 'auto' }; } },
  { name: 'tier.strong_review', fn: (m) => { m.lanes.runner.tier.strong_review = []; } },
  { name: 'max_changed_lines', fn: (m) => { m.lanes.runner.max_changed_lines = null; } },
  { name: 'max_review_requests', fn: (m) => { m.lanes.runner.max_review_requests = 2; } },
  { name: 'title_prefix', fn: (m) => { m.lanes.runner.title_prefix = 'chore: '; } },
  { name: 'max_batch', fn: (m) => { m.lanes.runner.max_batch = 4; } },
  { name: 'marker without prefix', fn: (m) => { m.lanes.runner.marker = 'Merged-By: x'; } },
  { name: 'marker with a newline', fn: (m) => { m.lanes.runner.marker = 'Auto-Merged-By: x\nfoo'; } },
  { name: 'marker with a carriage return', fn: (m) => { m.lanes.runner.marker = 'Auto-Merged-By: x\r'; } },
  { name: 'marker with nothing after the prefix', fn: (m) => { m.lanes.runner.marker = 'Auto-Merged-By: '; } },
  { name: 'base with ..', fn: (m) => { m.lanes.runner.base = 'a/../b'; } },
  { name: 'base with a leading -', fn: (m) => { m.lanes.runner.base = '-x'; } },
  { name: 'base with a leading /', fn: (m) => { m.lanes.runner.base = '/x'; } },
  { name: 'base with a space', fn: (m) => { m.lanes.runner.base = 'a b'; } },
  { name: 'empty base', fn: (m) => { m.lanes.runner.base = ''; } },
  { name: 'auto_merge as string', fn: (m) => { m.lanes.runner.auto_merge = 'true'; } },
  { name: 'freeze head with ..', fn: (m) => { m.lanes.runner.freeze_while_open = { head: '..', base: 'main' }; } },
  { name: 'freeze with an extra key', fn: (m) => { m.lanes.runner.freeze_while_open = { head: 'a', base: 'main', x: 1 }; } },
  { name: 'freeze missing base', fn: (m) => { m.lanes.runner.freeze_while_open = { head: 'a' }; } },
  { name: 'unknown top-level key', fn: (m) => { m.extra = 1; } },
  { name: 'unknown lane key', fn: (m) => { m.lanes.runner.extra = 1; } },
  { name: 'unknown tier key', fn: (m) => { m.lanes.runner.tier.extra = 1; } },
  { name: 'missing top-level key', fn: (m) => { delete m.hold_paths; } },
  { name: 'missing lane key', fn: (m) => { delete m.lanes.runner.marker; } },
];

for (const row of invalid) {
  test(`manifest rejects: ${row.name}`, () => {
    const result = parseManifest(JSON.stringify(change(row.fn)));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'manifest-invalid');
    assert.ok(result.errors.length > 0);
  });
}

test('a __proto__ key is an unknown key', () => {
  const text = '{"schema":1,"__proto__":{"x":1}}';
  const result = parseManifest(text);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'manifest-invalid');
});

test('a __proto__ lane name is rejected', () => {
  const m = valid();
  const text = JSON.stringify(m).replace('"lanes":{', '"lanes":{"__proto__":{},');
  const result = parseManifest(text);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'manifest-invalid');
});

// Content rules (rows M1 to M8).
const ruleSet = () => ({
  hold_on_add_delete: ['docs/specs/**'],
  hold_on_line_change: [{ glob: 'docs/specs/**', pattern: '^Status:' }],
});
const withRules = (rules) => change((m) => { m.content_rules = rules; });
const parse = (m) => parseManifest(JSON.stringify(m));

test('M1: a manifest without content_rules is valid and has none', () => {
  const result = parse(valid());
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result.manifest, 'content_rules'), false);
});

test('M2: one valid entry of each type, both, and empty arrays', () => {
  const all = ruleSet();
  for (const rules of [
    {},
    all,
    { hold_on_add_delete: all.hold_on_add_delete },
    { hold_on_line_change: all.hold_on_line_change },
    { hold_on_add_delete: [], hold_on_line_change: [] },
    { hold_on_line_change: [{ glob: 'a', pattern: 'x' }, { glob: 'b/**', pattern: 'y$' }] },
  ]) {
    const result = parse(withRules(rules));
    assert.deepEqual(result.ok === false ? result.errors : [], [], JSON.stringify(rules));
    assert.deepEqual(result.manifest.content_rules, rules);
  }
});

const badRules = [
  // M3
  ['M3 content_rules is null', null],
  ['M3 content_rules is an array', []],
  ['M3 content_rules is a string', 'rules'],
  ['M3 content_rules is a number', 1],
  ['M3 an unknown key in content_rules', { hold_on_everything: [] }],
  ['M3 an unknown key beside valid ones', { ...ruleSet(), extra: [] }],
  ...['keys_only', 'front_matter_only', 'sections_only'].map((key) => [`M3 the removed rule ${key}`, { [key]: [] }]),
  ['M3 hold_on_add_delete is an object', { hold_on_add_delete: {} }],
  ['M3 hold_on_add_delete is a string', { hold_on_add_delete: 'docs/**' }],
  ['M3 hold_on_line_change is null', { hold_on_line_change: null }],
  // M4
  ['M4 an entry that is a string', { hold_on_line_change: ['docs/**'] }],
  ['M4 an entry that is null', { hold_on_line_change: [null] }],
  ['M4 an entry that is an array', { hold_on_line_change: [[]] }],
  ['M4 hold_on_line_change without glob', { hold_on_line_change: [{ pattern: 'x' }] }],
  ['M4 hold_on_line_change without pattern', { hold_on_line_change: [{ glob: 'a' }] }],
  ['M4 an unknown key in a hold_on_line_change entry', { hold_on_line_change: [{ glob: 'a', pattern: 'x', flags: 'i' }] }],
  ['M4 keys in a hold_on_line_change entry', { hold_on_line_change: [{ glob: 'a', pattern: 'x', keys: ['k'] }] }],
  // M5
  ['M5 hold_on_add_delete entry that is a number', { hold_on_add_delete: [1] }],
  ['M5 hold_on_add_delete entry that is an object', { hold_on_add_delete: [{ glob: 'a' }] }],
  ['M5 hold_on_add_delete glob that is empty', { hold_on_add_delete: [''] }],
  ['M5 hold_on_add_delete glob with a leading slash', { hold_on_add_delete: ['/docs/**'] }],
  ...['?', '[', ']', '{', '}', '!', '\\'].map((c) => [`M5 hold_on_add_delete glob with ${c}`, { hold_on_add_delete: [`a${c}b`] }]),
  ['M5 hold_on_line_change glob that is invalid', { hold_on_line_change: [{ glob: 'a?b', pattern: 'x' }] }],
  ['M5 hold_on_line_change glob that is not a string', { hold_on_line_change: [{ glob: 1, pattern: 'x' }] }],
  // M6
  ['M6 pattern empty', { hold_on_line_change: [{ glob: 'a', pattern: '' }] }],
  ['M6 pattern ^', { hold_on_line_change: [{ glob: 'a', pattern: '^' }] }],
  ['M6 pattern $', { hold_on_line_change: [{ glob: 'a', pattern: '$' }] }],
  ['M6 pattern ^$', { hold_on_line_change: [{ glob: 'a', pattern: '^$' }] }],
  ['M6 pattern that is a number', { hold_on_line_change: [{ glob: 'a', pattern: 1 }] }],
  ['M6 pattern that is null', { hold_on_line_change: [{ glob: 'a', pattern: null }] }],
  ['M6 pattern that is an array', { hold_on_line_change: [{ glob: 'a', pattern: ['x'] }] }],
  ['M6 pattern with a newline', { hold_on_line_change: [{ glob: 'a', pattern: 'x\ny' }] }],
];
for (const [name, rules] of badRules) {
  test(`${name} is invalid`, () => {
    const result = parse(withRules(rules));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'manifest-invalid');
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.every((e) => typeof e === 'string' && e.length > 0));
    // The manifest is refused for the rule, not because the key is unknown.
    assert.ok(result.errors.some((e) => e.startsWith('content_rules') && !e.includes('unknown key "content_rules"')), result.errors.join('; '));
  });
}

test('content_rules is not accepted below the top level', () => {
  assert.equal(parse(change((m) => { m.lanes.runner.content_rules = {}; })).ok, false);
});

test('M8: the example manifest contains both rule types and is valid', () => {
  const example = JSON.parse(readExample());
  assert.deepEqual(Object.keys(example.content_rules).sort(), ['hold_on_add_delete', 'hold_on_line_change']);
  const result = parse(example);
  assert.deepEqual(result.ok === false ? result.errors : [], []);
  assert.equal(result.ok, true);
});

const parseObject = (m) => parseManifest(JSON.stringify(m));

test('max_open: a positive integer on a lane is accepted and kept', () => {
  for (const n of [1, 10]) {
    const m = valid();
    m.lanes.runner.max_open = n;
    const result = parseObject(m);
    assert.equal(result.ok, true, String(n));
    assert.equal(result.manifest.lanes.runner.max_open, n);
  }
});

test('max_open: zero, negative, fractional, a string or null is rejected', () => {
  for (const value of [0, -1, 1.5, '3', null]) {
    const m = valid();
    m.lanes.runner.max_open = value;
    const result = parseObject(m);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.match(result.errors.join('\n'), /max_open/);
  }
});

test('merge: "direct" and "queue" on a lane are accepted and kept; absent is valid', () => {
  for (const value of ['direct', 'queue']) {
    const m = valid();
    m.lanes.runner.merge = value;
    const result = parseObject(m);
    assert.equal(result.ok, true, value);
    assert.equal(result.manifest.lanes.runner.merge, value);
  }
  assert.equal(Object.hasOwn(parseObject(valid()).manifest.lanes.runner, 'merge'), false);
});

test('merge: any other value is manifest-invalid', () => {
  for (const value of ['Queue', 'squash', 'merge-queue', '', true, null, 1, ['queue'], { route: 'queue' }]) {
    const m = valid();
    m.lanes.runner.merge = value;
    const result = parseObject(m);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(result.code, 'manifest-invalid');
    assert.match(result.errors.join('\n'), /lanes\.runner\.merge: must be "direct" or "queue"/);
  }
});

test('merge: "queue" with freeze_while_open is manifest-invalid; "direct" with it is valid', () => {
  const freeze = { head: 'preview', base: 'main' };
  const queue = change((m) => { m.lanes.runner.merge = 'queue'; m.lanes.runner.freeze_while_open = freeze; });
  const result = parseObject(queue);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'manifest-invalid');
  assert.deepEqual(result.errors, ['lanes.runner.merge: "queue" cannot be combined with freeze_while_open']);
  assert.equal(parseObject(change((m) => { m.lanes.runner.merge = 'direct'; m.lanes.runner.freeze_while_open = freeze; })).ok, true);
});
