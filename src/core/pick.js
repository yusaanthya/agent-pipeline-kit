// `pick`: whether a run may claim, and which queue item it claims.
// Pure: no I/O, no clock, no randomness. The time is an input.
import { QUEUE_BRANCH } from './constants.js';
import { isItemFile, parseItem, queueLane } from './queue.js';

const CLAIM_PREFIX = 'claude/item-';
// A claim branch without a pull request is a claim in progress while its tip
// commit's committer date is less than this old, and an orphaned claim after that.
export const CLAIM_IN_PROGRESS_MS = 3 * 60 * 60 * 1000;

const sameRepo = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class Unevaluable extends Error {
  constructor(code, detail) {
    super(detail);
    this.code = code;
  }
}

/**
 * Claim branches (`claude/item-` heads) of the repository from which no pull
 * request of the repository exists, in any state.
 * @param {string} repo
 * @param {{name: string, sha: string}[]} branches the repository's branches
 * @param {{headRef: string, headRepo: string}[]} pulls the repository's pull requests, any state
 */
export function claimsWithoutPull(repo, branches, pulls) {
  const heads = new Set(pulls.filter((p) => sameRepo(p.headRepo, repo)).map((p) => p.headRef));
  return branches.filter((b) => b.name.startsWith(CLAIM_PREFIX) && !heads.has(b.name));
}

/**
 * @typedef {object} PickInput
 * @property {string|null} manifestText
 * @property {string} repo                  'owner/name'; compared case-insensitively
 * @property {number} now                   the time of the run, in milliseconds since the epoch
 * @property {{ref: string, sha: string}} base  the lane base and its tip, where the queue is read
 * @property {{name: string, type: string, text: string|null}[]} entries  the queue folder at the base tip; text of item files
 * @property {{name: string, sha: string}[]} branches  the repository's branches
 * @property {{number: number, state: string, headRef: string, headRepo: string, baseRef: string, title: string,
 *             mergedAt: string|null, mergeCommit: string|null}[]} pulls  the repository's pull requests, any state
 * @property {Record<string, string>} claimDates  committer date of the tip of each branch claimsWithoutPull returns
 * @property {{sha: string, parents: string[], message: string}[]} baseLog  every commit reachable from the base tip
 */

/**
 * @typedef {{action: 'stop', reason: string, detail: string}
 *   | {action: 'item', id: string, base: string, baseSha: string, skipped: object[]}
 *   | {action: 'none', reason: 'waiting'|'empty', skipped: object[]}} PickAction
 * @param {PickInput} input
 * @returns {(PickAction & {error?: undefined}) | {error: string, detail: string}}
 */
export function pick(input) {
  const queue = queueLane(input.manifestText);
  if (!queue.ok) return { error: queue.error, detail: queue.detail };
  try {
    return stop(input, queue.lane) ?? select(input, queue.lane);
  } catch (error) {
    if (error instanceof Unevaluable) return { error: error.code, detail: error.message };
    throw error;
  }
}

// A claim without a pull request, or the open-pull-request cap.
/** @returns {PickAction|null} */
function stop(input, lane) {
  const orphaned = [];
  const inProgress = [];
  for (const branch of claimsWithoutPull(input.repo, input.branches, input.pulls)) {
    const date = input.claimDates[branch.name];
    const at = typeof date === 'string' ? Date.parse(date) : NaN;
    if (Number.isNaN(at)) throw new Unevaluable('claim-date', `no committer date for ${branch.name}`);
    (input.now - at < CLAIM_IN_PROGRESS_MS ? inProgress : orphaned).push(branch.name);
  }
  if (orphaned.length > 0) return { action: 'stop', reason: 'orphaned-claim', detail: orphaned.sort().join(', ') };
  if (inProgress.length > 0) return { action: 'stop', reason: 'claim-in-progress', detail: inProgress.sort().join(', ') };
  if (typeof lane.max_open === 'number') {
    const open = input.pulls.filter((p) => p.state === 'open' && sameRepo(p.headRepo, input.repo) && p.headRef.startsWith(CLAIM_PREFIX)).length;
    if (open >= lane.max_open) return { action: 'stop', reason: 'open-cap', detail: `${open} >= ${lane.max_open}` };
  }
  return null;
}

/** @returns {PickAction} */
function select(input, lane) {
  const files = input.entries.filter(isItemFile);
  const names = new Set(files.map((f) => f.name.slice(0, -3)));
  const valid = new Map();
  const skipped = [];
  for (const file of [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const name = file.name.slice(0, -3);
    const parsed = parseItem(file.name, file.text);
    const missing = parsed.ok ? parsed.item.dependsOn.find((id) => !names.has(id)) : undefined;
    if (!parsed.ok) skipped.push({ item: name, reason: 'invalid', detail: parsed.error });
    else if (missing !== undefined) skipped.push({ item: name, reason: 'invalid', detail: `dependsOn: names a missing item ${missing}` });
    else valid.set(name, parsed.item);
  }

  // Claims: a claim branch of the repository, or a pull request from one in any state.
  const own = input.pulls.filter((p) => sameRepo(p.headRepo, input.repo));
  const claimed = new Set();
  for (const ref of [...input.branches.map((b) => b.name), ...own.map((p) => p.headRef)]) {
    const match = QUEUE_BRANCH.exec(ref);
    if (match) claimed.add(match[1]);
  }

  const graph = new Map(input.baseLog.map((c) => [c.sha, c]));
  const reverted = (p) => isReverted(p, graph, input.repo);
  const states = new Map();
  const visiting = new Set();

  // The state of a dependency: satisfied, waiting, or never (with the item where the chain fails).
  function dependency(id) {
    if (!valid.has(id)) return { state: 'never', reason: 'dependency-invalid', at: id };
    if (claimed.has(id)) {
      const pulls = own.filter((p) => p.headRef === `${CLAIM_PREFIX}${id}`);
      const intoBase = pulls.filter((p) => typeof p.mergedAt === 'string' && p.baseRef === lane.base);
      if (intoBase.some((p) => !reverted(p))) return { state: 'satisfied' };
      if (pulls.length === 0 || pulls.some((p) => p.state === 'open')) return { state: 'waiting', at: id };
      return { state: 'never', reason: intoBase.length > 0 ? 'dependency-reverted' : 'dependency-closed', at: id };
    }
    if (valid.get(id).status !== 'ready') return { state: 'never', reason: 'dependency-not-ready', at: id };
    const chain = chainOf(id);
    return chain.state === 'never' ? chain : { state: 'waiting', at: id };
  }

  // The combined state of an unclaimed item's dependencies.
  function chainOf(id) {
    if (states.has(id)) return states.get(id);
    if (visiting.has(id)) return { state: 'never', reason: 'dependency-cycle', at: id };
    visiting.add(id);
    let result = { state: 'satisfied' };
    for (const dep of valid.get(id).dependsOn) {
      const state = dependency(dep);
      if (state.state === 'never') { result = state; break; }
      if (state.state === 'waiting' && result.state === 'satisfied') result = state;
    }
    visiting.delete(id);
    states.set(id, result);
    return result;
  }

  const candidates = [...valid.values()]
    .filter((item) => !claimed.has(item.id) && item.status === 'ready')
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  /** @type {import('./queue.js').QueueItem|null} */
  let chosen = null;
  let waiting = false;
  for (const item of candidates) {
    const chain = chainOf(item.id);
    if (chain.state === 'satisfied') {
      chosen ??= item;
      continue;
    }
    if (chain.state === 'waiting') waiting = true;
    skipped.push({ item: item.id, reason: chain.state === 'waiting' ? 'dependency-unmerged' : chain.reason, detail: chain.at });
  }
  if (chosen !== null) return { action: 'item', id: chosen.id, base: lane.base, baseSha: input.base.sha, skipped };
  return { action: 'none', reason: waiting ? 'waiting' : 'empty', skipped };
}

// Whether a commit on the base that is not an ancestor of the pull request's
// merge commit reverts it: a message containing `Reverts <repo>#<n>`, or a
// title that starts with `Revert "<title>"` or with `Revert "<title> (#`, the
// form a squash merge gives the reverted commit.
function isReverted(pull, graph, repo) {
  if (!graph.has(pull.mergeCommit)) {
    throw new Unevaluable('merge-commit-not-on-base', `the merge commit of pull request #${pull.number} is not on the base`);
  }
  const before = new Set();
  const stack = [pull.mergeCommit];
  while (stack.length > 0) {
    const sha = stack.pop();
    if (before.has(sha) || !graph.has(sha)) continue;
    before.add(sha);
    stack.push(...graph.get(sha).parents);
  }
  const body = new RegExp(`Reverts ${escape(repo)}#${pull.number}(?!\\d)`, 'i');
  const titles = [`Revert "${pull.title}"`, `Revert "${pull.title} (#`];
  for (const commit of graph.values()) {
    if (before.has(commit.sha)) continue;
    const first = commit.message.split('\n')[0];
    if (body.test(commit.message) || titles.some((title) => first.startsWith(title))) return true;
  }
  return false;
}
