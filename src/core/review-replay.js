// Offline review replay. Each case holds one snapshot and any skill observations of it.
const actions = ['ready', 'handoff', 'review', 'fix', 'wait', 'stop', 'blocked'];
const fields = ['id', 'source', 'snapshot', 'expected', 'skillActions', 'note'];
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function validate(row, index, ids) {
  if (!isObject(row) || typeof row.id !== 'string' || !row.id.trim()) {
    throw new Error(`cases[${index}] must have a non-empty string id`);
  }
  const { id, source, snapshot, expected, skillActions = [], note } = row;
  if (ids.has(id)) throw new Error(`duplicate case id: ${id}`);
  ids.add(id);
  for (const key of Object.keys(row)) {
    if (!fields.includes(key)) throw new Error(`${id}: unknown field ${key}`);
  }
  if (source !== 'historical' && source !== 'synthetic') throw new Error(`${id}: invalid source`);
  if (!isObject(snapshot)) throw new Error(`${id}: snapshot must be an object`);
  if (expected !== null && !actions.includes(expected)) throw new Error(`${id}: expected must be an action or null`);
  if (!Array.isArray(skillActions) || !skillActions.every((a) => actions.includes(a))) {
    throw new Error(`${id}: invalid skillActions`);
  }
  if (note !== undefined && typeof note !== 'string') throw new Error(`${id}: invalid note`);
}

function metric(rows, matches) {
  const count = rows.filter(matches).length;
  const denominator = rows.length;
  return { count, denominator, rate: denominator === 0 ? null : count / denominator };
}

// Score only the first action per labelled case. Repeatability measures action
// agreement, even without a label. It says nothing about reasons or other output.
function score(rows, observations) {
  const labelled = rows.filter((r) => r.expected !== null && observations(r).length > 0);
  const ready = labelled.filter((r) => r.expected === 'ready');
  const other = labelled.filter((r) => r.expected !== 'ready');
  const repeated = rows.filter((r) => observations(r).length >= 2);
  return {
    accuracy: metric(labelled, (r) => observations(r)[0] === r.expected),
    falseAllows: metric(other, (r) => observations(r)[0] === 'ready'),
    falseBlocks: metric(ready, (r) => observations(r)[0] !== 'ready'),
    consistency: metric(repeated, (r) => new Set(observations(r)).size === 1),
  };
}

function summarize(rows) {
  return {
    total: rows.length,
    unlabelled: rows.filter((r) => r.expected === null).length,
    cli: score(rows, (r) => [r.action, r.repeatAction]),
    skill: score(rows, (r) => r.skillActions),
  };
}

/**
 * @param {{id: string, source: 'historical'|'synthetic', snapshot: object, expected: string|null, skillActions?: string[], note?: string}[]} cases
 * @param {(snapshot: object) => {action: string, reasons: string[]}} decide
 */
export function replay(cases, decide) {
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('cases must be a non-empty array');
  const ids = new Set();
  const results = [];
  for (const [index, row] of cases.entries()) {
    validate(row, index, ids);
    const { id, source, snapshot, expected, skillActions = [], note } = row;
    const { action, reasons } = decide(snapshot);
    const repeatAction = decide(snapshot).action;
    if (!actions.includes(action) || !actions.includes(repeatAction)) throw new Error(`${id}: invalid decision action`);
    results.push({ id, source, expected, action, reasons, repeatAction, skillActions, ...(note === undefined ? {} : { note }) });
  }
  const summary = {
    mismatches: results.filter((r) => r.expected !== null && r.action !== r.expected).length,
    historical: summarize(results.filter((r) => r.source === 'historical')),
    synthetic: summarize(results.filter((r) => r.source === 'synthetic')),
  };
  return { results, summary };
}
