// Check runs: which run of a required check counts, and what it says.
// Pure: no I/O, no clock, no randomness.
import { ACTIONS_APP_SLUG } from './constants.js';

export const timeOf = (value) => (value === null || value === undefined ? NaN : Date.parse(value));

// The latest run by start time, then by id.
export function latestRun(runs) {
  let best = null;
  for (const run of runs) {
    if (best === null) { best = run; continue; }
    const a = timeOf(run.started_at);
    const b = timeOf(best.started_at);
    const aKey = Number.isNaN(a) ? -Infinity : a;
    const bKey = Number.isNaN(b) ? -Infinity : b;
    if (aKey > bKey || (aKey === bKey && run.id > best.id)) best = run;
  }
  return best;
}

/**
 * The state of one required check on a commit: its latest run from GitHub Actions.
 * @param {object[]} checkRuns REST check runs of the commit
 * @param {string} name the check-run name
 * @param {number|null} tMs replay: only what had happened by this time counts; null for live
 * @returns {{state: 'missing'|'running'|'success'|'failure'} | {state: 'other', conclusion: string}}
 */
export function checkState(checkRuns, name, tMs) {
  const runs = (checkRuns ?? []).filter((run) => run.name === name && run.app?.slug === ACTIONS_APP_SLUG &&
    (tMs === null || timeOf(run.started_at) <= tMs));
  const run = latestRun(runs);
  if (run === null) return { state: 'missing' };
  const completedAt = timeOf(run.completed_at);
  const done = run.status === 'completed' && (tMs === null || (!Number.isNaN(completedAt) && completedAt <= tMs));
  if (!done) return { state: 'running' };
  if (run.conclusion === 'success') return { state: 'success' };
  if (run.conclusion === 'failure') return { state: 'failure' };
  return { state: 'other', conclusion: String(run.conclusion) };
}
