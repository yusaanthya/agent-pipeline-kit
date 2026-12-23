// `tend`: which open queue pull requests to evaluate, and what a verdict asks of the run.
// Pure: no I/O, no clock, no randomness.
import { QUEUE_BRANCH } from './constants.js';
import { queueLane } from './queue.js';

// The note the run writes when it marks a pull request for the owner, per cap reason.
const CAP_NOTES = Object.freeze([
  ['fix-round-cap', 'Fix-round cap reached; left for the owner.'],
]);

/**
 * The open pull requests of the queue lane: head `claude/item-<id>` in this
 * repository, base the lane's base; oldest first, then by number.
 * @param {string|null} manifestText
 * @param {string} repo 'owner/name'; compared case-insensitively
 * @param {{number: number, headRef: string, headRepo: string, baseRef: string, createdAt: string}[]} pulls the open pull requests
 * @returns {{ok: true, lane: string, pulls: number[]} | {ok: false, error: string, detail: string}}
 */
export function tendPulls(manifestText, repo, pulls) {
  const queue = queueLane(manifestText);
  if (!queue.ok) return queue;
  const own = pulls.filter((p) => typeof p.headRepo === 'string' && p.headRepo.toLowerCase() === repo.toLowerCase() &&
    QUEUE_BRANCH.test(p.headRef) && p.baseRef === queue.lane.base);
  own.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
  return { ok: true, lane: queue.name, pulls: own.map((p) => p.number) };
}

/**
 * What a verdict of `evaluate` asks of the run.
 * @param {Pick<import('./verdict.js').Verdict, 'verdict'|'reasons'>} verdict
 * @returns {{action: 'merge'|'fix'|'update'|'skip', note?: undefined, error?: undefined} | {action: 'mark', note: string, error?: undefined} | {error: 'collect-failed', detail: string}}
 */
export function tendStep(verdict) {
  const failed = verdict.reasons.find((r) => r.code === 'collect-failed');
  if (failed !== undefined) return { error: 'collect-failed', detail: String(failed.detail ?? '') };
  const notes = CAP_NOTES.filter(([code]) => verdict.reasons.some((r) => r.code === code)).map(([, note]) => note);
  if (notes.length > 0) return { action: 'mark', note: notes.join(' ') };
  if (verdict.verdict === 'merge') return { action: 'merge' };
  if (verdict.verdict === 'fix:ci' || verdict.verdict === 'fix:codex') return { action: 'fix' };
  if (verdict.verdict === 'update:base') return { action: 'update' };
  return { action: 'skip' };
}
