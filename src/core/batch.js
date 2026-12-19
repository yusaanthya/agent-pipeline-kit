// Batch tests: one commit that merges several pull request heads into the lane
// base, so that one CI run stands for all of them. This module reads the facts
// the collector gathered about such commits and decides what they prove.
// Pure: no I/O, no clock, no randomness.
import { BATCH_BRANCH_PREFIX, BATCH_TRAILER } from './constants.js';
import { checkState } from './checks.js';

const SHA = /^[0-9a-f]{40}$/;

/**
 * @typedef {{commit: string, valid: false, why: string} |
 *   {commit: string, valid: true, baseSha: string, baseTree: string, heads: string[], trees: string[], checkRuns: object[],
 *    change?: {files: import('./verdict.js').FileChange[], contents?: object}}} Batch
 *   A valid batch merged `heads` into `baseSha` in order; `trees[i]` is the tree after `heads[i]`.
 *   `change` is what the step of the evaluated pull request's head changed, from the tree before
 *   that step to the tree after it; present on a batch that holds that head.
 *
 * @typedef {object} BatchFacts
 * @property {string} baseTree       the tree of GateInput.baseSha
 * @property {{state: 'none'|'many'} | {state: 'one', sha: string}} trailer
 *           the batch named by a commit message; live: the base tip's, replay: the merge commit's
 * @property {string|null} mergedTree replay only: the tree of the merge commit
 * @property {Batch[]} batches       live: the batches built on the base tip, and the trailer's; replay: the trailer's
 */

/** The branch of the `n`th batch built on a base tip. */
export const batchBranch = (baseSha, n) => `${BATCH_BRANCH_PREFIX}${baseSha}-${n}`;

/** The line `merge` adds to the squash commit of a pull request merged on batch evidence. */
export const batchTrailer = (commit) => `${BATCH_TRAILER}${commit}`;

/**
 * The batch a commit message names: exact `Batch-Tested: <sha>` lines.
 * @param {string|null} message
 * @returns {{state: 'none'|'many'} | {state: 'one', sha: string}}
 */
export function trailerOf(message) {
  if (typeof message !== 'string') return { state: 'none' };
  const shas = message.split('\n').map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.startsWith(BATCH_TRAILER) && SHA.test(line.slice(BATCH_TRAILER.length)))
    .map((line) => line.slice(BATCH_TRAILER.length));
  if (shas.length === 0) return { state: 'none' };
  if (shas.length > 1) return { state: 'many' };
  return { state: 'one', sha: shas[0] };
}

/**
 * The required checks on a batch commit, as one state. A failed check wins over
 * one that has not finished: the batch is already known to fail.
 * @param {object[]} checkRuns
 * @param {'none'|string[]} checks the manifest's `checks`
 * @param {number|null} tMs
 * @returns {{state: 'success'|'pending'} | {state: 'failure'|'other', name: string}}
 */
export function batchChecks(checkRuns, checks, tMs) {
  if (checks === 'none') return { state: 'success' };
  const states = checks.map((name) => ({ name, ...checkState(checkRuns, name, tMs) }));
  const failed = states.find((s) => s.state === 'failure');
  if (failed) return { state: 'failure', name: failed.name };
  const other = states.find((s) => s.state === 'other');
  if (other) return { state: 'other', name: other.name };
  if (states.some((s) => s.state === 'missing' || s.state === 'running')) return { state: 'pending' };
  return { state: 'success' };
}

// What one batch says about a head, strongest first. A head that failed alone on
// this base is fixed even while it waits its turn in an older batch: that batch
// passed with heads before it that have not merged. A check that neither passed
// nor failed outranks everything that would ask for another batch (`order`,
// `failed`), so that a batch is never built again for a result that says nothing.
const STRENGTH = ['tested', 'pending', 'failed-alone', 'other', 'order', 'failed'];

/**
 * What the batches prove for a pull request head that does not contain the base tip.
 * A batch counts for the head when the base now holds exactly what the batch held
 * before that head: the batch base for its first head, else the tree after the head before it.
 * @param {{batch: BatchFacts|null|undefined, headSha: string, checks: 'none'|string[], tMs: number|null, replay: boolean}} facts
 * @returns {{reason: null, commit: string, change: object|null} | {reason: import('./verdict.js').Reason, commit: null}}
 *          `commit` is the batch that stands as the evidence when there is no reason, and
 *          `change` is what the head's step in it changed, or null when the batch does not say
 */
export function batchEvidence({ batch, headSha, checks, tMs, replay }) {
  const needed = { reason: { verdict: 'test:batch', code: 'batch-needed' }, commit: null };
  if (!batch) return needed;
  let best = null;
  for (const b of batch.batches) {
    if (!b.valid) continue;
    // Replay: only the batch the merge commit names.
    if (replay && !(batch.trailer.state === 'one' && batch.trailer.sha === b.commit)) continue;
    const i = b.heads.indexOf(headSha);
    if (i === -1) continue;
    const states = [b.baseTree, ...b.trees];
    const at = states.indexOf(batch.baseTree);
    // The base holds something this batch never held, or already holds this head.
    if (at === -1 || at > i) continue;
    const checked = batchChecks(b.checkRuns, checks, tMs);
    let kind;
    if (checked.state === 'failure') kind = b.heads.length === 1 ? 'failed-alone' : 'failed';
    else if (checked.state === 'other') kind = 'other';
    else if (checked.state === 'pending') kind = 'pending';
    else kind = at === i ? 'tested' : 'order';
    if (best === null || STRENGTH.indexOf(kind) < STRENGTH.indexOf(best.kind)) best = { kind, b, i, checked };
  }
  if (best === null) return needed;
  const { kind, b, i, checked } = best;
  const reason = (verdict, code, detail) => ({ reason: { verdict, code, detail }, commit: null });
  if (kind === 'tested') {
    // Replay: the merge must have produced the tree the batch held after this head.
    if (replay && batch.mergedTree !== b.trees[i]) return reason('blocked:batch', 'batch-tree-mismatch', b.commit);
    return { reason: null, commit: b.commit, change: b.change ?? null };
  }
  if (kind === 'pending') return reason('wait:batch', 'batch-pending', b.commit);
  if (kind === 'order') return reason('wait:batch', 'batch-order', b.commit);
  if (kind === 'failed-alone') return reason('fix:ci', 'batch-check-failed', `${checked.name} on ${b.commit}`);
  if (kind === 'failed') return reason('test:batch', 'batch-failed', b.commit);
  // As for a check on the head itself: neither passed nor failed is a stop, not a new test.
  return reason('blocked:batch', 'batch-check-conclusion', `${checked.name} on ${b.commit}`);
}

/**
 * Live only: the base tip was merged on a batch, so the base must hold what that
 * batch held after one of its heads. Anything else stops the lane until the base moves.
 * @param {BatchFacts|null|undefined} batch
 * @returns {import('./verdict.js').Reason|null}
 */
export function landedReason(batch) {
  if (!batch || batch.trailer.state === 'none') return null;
  if (batch.trailer.state === 'many') return { verdict: 'blocked:batch', code: 'batch-trailer-ambiguous' };
  const b = batch.batches.find((x) => x.commit === batch.trailer.sha);
  // A named commit that is not a batch the kit can recompute proves nothing either way.
  if (!b || !b.valid) return null;
  if (!b.trees.includes(batch.baseTree)) return { verdict: 'blocked:batch', code: 'batch-tree-mismatch', detail: b.commit };
  return null;
}

/**
 * The head sets of the batches built on the base tip whose required checks failed.
 * @param {BatchFacts|null|undefined} batch
 * @param {'none'|string[]} checks
 * @returns {string[][]}
 */
export function failedBatches(batch, checks) {
  if (!batch) return [];
  return batch.batches
    .filter((b) => b.valid && b.baseTree === batch.baseTree && batchChecks(b.checkRuns, checks, null).state === 'failure')
    .map((b) => [...b.heads]);
}

/**
 * Which pull requests the next batch holds: the oldest ones, at most `maxBatch`,
 * halved while the set contains a whole batch that already failed on this base,
 * because that batch would fail again. A pull request that failed alone is left out.
 * @param {{pr: number, headSha: string}[]} eligible oldest first
 * @param {string[][]} failed head sets of the failed batches on this base
 * @param {number} maxBatch
 * @returns {{pr: number, headSha: string}[]}
 */
export function planBatch(eligible, failed, maxBatch) {
  const knownToFail = (set) => failed.some((heads) => heads.every((h) => set.some((p) => p.headSha === h)));
  let rest = [...eligible];
  while (rest.length > 0) {
    let size = Math.min(maxBatch, rest.length);
    while (size > 1 && knownToFail(rest.slice(0, size))) size = Math.ceil(size / 2);
    if (!knownToFail(rest.slice(0, size))) return rest.slice(0, size);
    rest = rest.slice(1);
  }
  return [];
}
