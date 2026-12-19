// `tend`: which open queue pull requests to evaluate, and what a verdict asks of the run.
// Pure: no I/O, no clock, no randomness.
import { QUEUE_BRANCH } from './constants.js';
import { queueLane } from './queue.js';

// The note the run writes when it marks a pull request for the owner, per cap reason.
const CAP_NOTES = Object.freeze([
  ['fix-round-cap', 'Fix-round cap reached; left for the owner.'],
  ['review-cap', 'Review-request cap reached; left for the owner.'],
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
 * @param {import('./verdict.js').Verdict} verdict
 * @returns {{action: 'merge'|'fix'|'update'|'batch'} | {action: 'mark', note: string} | {action: 'skip', batch?: 'pending'|'order'} | {error: 'collect-failed', detail: string}}
 *          `batch`: the pull request needs a batch test. A skip with `batch: 'pending'` waits for a batch's
 *          checks; with `batch: 'order'` it waits for the pull requests before it in a batch.
 */
export function tendStep(verdict) {
  const failed = verdict.reasons.find((r) => r.code === 'collect-failed');
  if (failed !== undefined) return { error: 'collect-failed', detail: String(failed.detail ?? '') };
  const notes = CAP_NOTES.filter(([code]) => verdict.reasons.some((r) => r.code === code)).map(([, note]) => note);
  if (notes.length > 0) return { action: 'mark', note: notes.join(' ') };
  if (verdict.verdict === 'merge') return { action: 'merge' };
  if (verdict.verdict === 'fix:ci' || verdict.verdict === 'fix:codex') return { action: 'fix' };
  if (verdict.verdict === 'update:base') return { action: 'update' };
  if (verdict.verdict === 'test:batch') return { action: 'batch' };
  if (verdict.verdict === 'wait:batch') {
    return { action: 'skip', batch: verdict.reasons[0]?.code === 'batch-order' ? 'order' : 'pending' };
  }
  return { action: 'skip' };
}

/**
 * What the run does for the lane, from the steps of its pull requests, oldest first.
 * The oldest pull request that asks for a merge, a fix, an update or a mark is acted
 * on, as before batches, unless an older one wants a batch test: then only a merge
 * still comes first, a batch test is asked for when no batch is being checked, and
 * the other action is taken when one is. A pull request wants a batch test when it
 * needs one, or waits in a batch whose earlier pull requests do not merge.
 * @param {{pr: number, headSha: string, verdict: import('./verdict.js').Verdict, step: ReturnType<typeof tendStep>}[]} entries
 *        the pull requests evaluated so far
 * @param {boolean} complete whether every pull request of the lane is in `entries`
 * @returns {{kind: 'act', entry: object, skipped: object[]} | {kind: 'batch', pulls: {pr: number, headSha: string}[], skipped: object[]} |
 *           {kind: 'none', skipped: object[]} | null}
 *          null: undecided until more pull requests are evaluated. `skipped` lists, with their verdicts, the
 *          evaluated pull requests the answer does not act on: for `act`, those before the one acted on.
 */
export function tendLane(entries, complete) {
  const brief = (e) => ({ pr: e.pr, verdict: e.verdict.verdict, reasons: e.verdict.reasons });
  const act = (entry) => ({ kind: 'act', entry, skipped: entries.slice(0, entries.indexOf(entry)).map(brief) });
  const wants = (e) => e.step.action === 'batch' || e.step.batch === 'order';
  let wanting = false;
  let other = null;
  for (const e of entries) {
    if (e.step.action === 'merge') return act(e);
    if (e.step.action === 'fix' || e.step.action === 'update' || e.step.action === 'mark') {
      if (!wanting) return act(e);
      other ??= e;
    }
    if (wants(e)) wanting = true;
  }
  if (!complete) return null;
  if (wanting && !entries.some((e) => e.step.batch === 'pending')) {
    return {
      kind: 'batch',
      pulls: entries.filter(wants).map((e) => ({ pr: e.pr, headSha: e.headSha })),
      skipped: entries.filter((e) => !wants(e)).map(brief),
    };
  }
  if (other !== null) return act(other);
  return { kind: 'none', skipped: entries.map(brief) };
}
