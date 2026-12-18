import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../../src/core/review-replay.js';

const decide = ({ action }) => ({ action, reasons: ['example'] });
const row = (id, expected, action, skillActions) => ({ id, source: 'synthetic', expected, snapshot: { action }, skillActions });
const none = { count: 0, denominator: 0, rate: null };

test('replay separates sources and counts exact disagreements even between two non-ready actions', () => {
  const { results, summary } = replay([
    row('a', 'fix', 'ready'),
    row('b', 'wait', 'handoff'),
    row('c', 'ready', 'review'),
    row('d', 'ready', 'ready'),
    row('e', 'stop', 'stop'),
    { id: 'f', source: 'historical', expected: 'ready', snapshot: { action: 'blocked' }, note: 'missing evidence' },
  ], decide);
  assert.deepEqual(results.at(-1), {
    id: 'f', source: 'historical', expected: 'ready', action: 'blocked', reasons: ['example'],
    repeatAction: 'blocked', skillActions: [], note: 'missing evidence',
  });
  assert.equal(summary.mismatches, 4);
  assert.deepEqual(summary.synthetic, {
    total: 5,
    unlabelled: 0,
    cli: {
      accuracy: { count: 2, denominator: 5, rate: 0.4 },
      falseAllows: { count: 1, denominator: 3, rate: 1 / 3 },
      falseBlocks: { count: 1, denominator: 2, rate: 0.5 },
      consistency: { count: 5, denominator: 5, rate: 1 },
    },
    skill: { accuracy: none, falseAllows: none, falseBlocks: none, consistency: none },
  });
  assert.deepEqual(summary.historical.cli.falseAllows, none);
  assert.deepEqual(summary.historical.cli.falseBlocks, { count: 1, denominator: 1, rate: 1 });
});

test('replay scores only the first skill action and uses all repeats for consistency, including unlabelled cases', () => {
  const { summary } = replay([
    row('a', 'wait', 'wait', ['ready', 'ready', 'ready']),
    row('b', 'ready', 'ready', ['ready', 'fix', 'ready']),
    row('c', 'ready', 'ready', ['stop']),
    row('d', null, 'ready', ['fix', 'fix']),
    row('e', 'blocked', 'blocked', []),
  ], decide);
  assert.equal(summary.mismatches, 0);
  assert.equal(summary.synthetic.unlabelled, 1);
  assert.deepEqual(summary.synthetic.cli.accuracy, { count: 4, denominator: 4, rate: 1 });
  assert.deepEqual(summary.synthetic.skill, {
    accuracy: { count: 1, denominator: 3, rate: 1 / 3 },
    falseAllows: { count: 1, denominator: 1, rate: 1 },
    falseBlocks: { count: 1, denominator: 2, rate: 0.5 },
    consistency: { count: 2, denominator: 3, rate: 2 / 3 },
  });
});

test('replay compares two CLI actions on the same snapshot even when there is no ground truth', () => {
  const input = row('a', null, 'fix', ['ready']);
  const actions = ['review', 'ready'];
  const { results, summary } = replay([input], (snapshot) => {
    assert.equal(snapshot, input.snapshot);
    return { action: actions.shift(), reasons: [] };
  });
  assert.equal(results[0].repeatAction, 'ready');
  assert.equal(summary.mismatches, 0);
  assert.deepEqual(summary.synthetic.cli, {
    accuracy: none, falseAllows: none, falseBlocks: none, consistency: { count: 0, denominator: 1, rate: 0 },
  });
  assert.deepEqual(summary.synthetic.skill.accuracy, none);
  assert.deepEqual(summary.historical.cli.consistency, none);
});

test('replay rejects empty input, invalid case data, duplicate ids across sources and unknown decisions', () => {
  const valid = row('a', null, 'wait');
  for (const cases of [null, {}, [], [null], [{}]]) assert.throws(() => replay(cases, decide), /cases/);
  for (const patch of [
    { id: '' }, { id: ' ' }, { id: 1 }, { source: 'other' }, { snapshot: null }, { snapshot: [] },
    { expected: undefined }, { expected: 'merge' }, { skillActions: 'fix' }, { skillActions: ['fix', null] },
    { skillActions: ['merge'] }, { note: 1 }, { skillAction: 'ready' },
  ]) {
    assert.throws(() => replay([{ ...valid, ...patch }], decide), new RegExp(Object.keys(patch)[0]));
  }
  assert.throws(() => replay([valid, { ...valid, source: 'historical' }], decide), /duplicate/);
  assert.throws(() => replay([row('a', null, 'merge')], decide), /invalid decision/);
});
