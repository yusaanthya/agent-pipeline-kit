// The verdict function.
// Pure: no I/O, no clock, no randomness, no environment reads. It never
// mutates its input.
import {
  ACTIONS_APP_SLUG, FLOOR, MERGE_QUEUE_BOT, QUEUE_BRANCH, REPORT_DIR, VERDICT_ORDER,
} from './constants.js';
import { matches } from './glob.js';
import { evaluateContentRules } from './content.js';
import { parseManifest } from './manifest.js';
import { readMergeField } from './queue.js';
import { judgeCodex } from './codex.js';

/**
 * @typedef {object} GateInput
 * @property {1} schema
 * @property {string} repo                 'owner/name'; compared case-insensitively
 * @property {string|null} manifestText    raw manifest text; null if the file does not exist
 * @property {string|null} asOf            ISO 8601 UTC merge time for replay; null for live
 * @property {PullFacts} pr
 * @property {FileChange[]} files          merge-base..head, from git
 * @property {string} baseSha              live: tip of pr.baseRef; replay: first parent of the merge commit
 * @property {boolean} baseIsAncestor
 * @property {string|null} [queueItemText] present only when headRef matches QUEUE_BRANCH; null if the file is absent at baseSha; the core reads it only when the lane is the queue lane
 * @property {Record<string, {base: ContentSide, head: ContentSide}>} [contents]
 *           keyed by the diff path; present exactly for the paths contentTargets(manifest, files) returns
 * @property {CheckRun[]} checkRuns        REST check runs on headSha
 * @property {{comments: object[], reviewComments: object[], reviews: object[]}} codex
 *           REST issue comments (id, user.id, user.login, body, created_at, updated_at),
 *           review comments (+ commit_id, original_commit_id, in_reply_to_id),
 *           reviews (id, user, body, state, commit_id, submitted_at)
 * @property {{number: number, createdAt: string, closedAt: string|null}[]} haltIssues
 *           live: the open issues carrying HALT_LABEL; replay: those carrying it now, any state
 * @property {{number: number, headRef: string, headRepo: string, baseRef: string, createdAt: string, closedAt: string|null}[]} pulls
 *           live: open pull requests; replay: candidates for the freeze, any state
 * @property {MergeQueueFacts} [mergeQueue] live only, present exactly when the head's lane merges through the merge queue
 * @property {string|null} [firstParentLog] output of `git log --first-parent --format=%B <merge base>..<head>`; read only when a lane sets max_fix_rounds; missing means no count
 * @property {string|null} mergeMessage    replay only: the merge commit's message, for the CLI output; null for live
 * @property {string|null} [mergeCommit]   replay only: the merge commit's SHA, for the CLI output; the core does not read it
 * @property {string[]} limits             facts the collector could not establish as of asOf
 */

/**
 * @typedef {object} MergeQueueFacts       GitHub REST: the issue timeline, the repository, the pull request, the branch rules
 * @property {boolean} inQueue             the latest merge-queue event of the timeline is `added_to_merge_queue`
 * @property {string|null} addedAt         that event's time, while in the queue
 * @property {{createdAt: string|null, actor: {id: number|null, login: string|null, type: string|null}|null}|null} removal
 *           the latest event, when it is `removed_from_merge_queue`; REST gives no reason, only the actor
 * @property {string|null} body            the pull request body
 * @property {string|null} squashTitle     the repository's squash_merge_commit_title
 * @property {string|null} squashMessage   the repository's squash_merge_commit_message
 * @property {string[]} mergeMethods       `parameters.merge_method` of each active `merge_queue` rule of the base
 */

/**
 * @typedef {{state: 'absent'} | {state: 'present', size: number, bytes: Uint8Array|null}} ContentSide
 *           bytes is null when size exceeds CONTENT_MAX_BYTES: the collector does not read the blob
 */

/**
 * @typedef {object} PullFacts
 * @property {number} number
 * @property {'open'|'closed'} state
 * @property {boolean} merged
 * @property {boolean} draft
 * @property {string} title                replay: the title as of asOf
 * @property {string|null} body            the current body, also in a replay; only `tend` reads it
 * @property {string} headRepo             'owner/name'
 * @property {string} headRef
 * @property {string} headSha              40 lowercase hex, equal to the fetched head ref
 * @property {string} baseRef
 * @property {boolean|null} mergeable
 */

/**
 * @typedef {object} FileChange
 * @property {string} path                 decoded UTF-8
 * @property {boolean} pathBytesOk         false if decoding was lossy
 * @property {'A'|'M'|'D'|'T'} status
 * @property {string|null} baseMode        null when status is 'A'
 * @property {string|null} headMode        null when status is 'D'
 * @property {boolean|null} headHasNul     null unless headMode is '100644'
 * @property {number|null} added           null for a binary numstat entry
 * @property {number|null} deleted
 */

/** @typedef {{verdict: string, code: string, detail?: string}} Reason */
/** @typedef {{id: number, name: string, app?: {slug?: string}|null, status: string, conclusion: string|null, started_at: string|null, completed_at: string|null}} CheckRun */
/** @import { Lane, Manifest } from './manifest.js' */

/**
 * @typedef {object} Verdict
 * @property {string} verdict              'merge', 'hold:owner', 'fix:ci', 'fix:codex',
 *                                         'update:base', 'wait:<what>' or 'blocked:<why>'
 * @property {string|null} lane
 * @property {string} headSha
 * @property {Reason[]} reasons            every failed condition, sorted by VERDICT_ORDER, stable within a class
 * @property {{method: 'squash', route?: undefined, expectedHeadSha: string, commitMessage: string}|{route: 'queue', expectedHeadSha: string, marker: string}|null} merge
 *                                         non-null only when verdict is 'merge'; the second form on a lane with "merge": "queue"
 * @property {{state: string, code: string|null}} codex
 * @property {string[]} limits             input.limits plus the core's own (for example 'codex-edited-after-merge')
 */

const rank = (verdict) => {
  let cls = verdict;
  if (verdict.startsWith('blocked:')) cls = 'blocked';
  else if (verdict.startsWith('wait:') && verdict !== 'wait:halt' && verdict !== 'wait:freeze') cls = 'wait';
  const index = VERDICT_ORDER.indexOf(cls);
  if (index === -1) throw new Error(`verdict outside the precedence list: ${verdict}`);
  return index;
};

// Reasons sorted by VERDICT_ORDER, stable within a class.
const sortReasons = (reasons) => reasons
  .map((reason, index) => ({ reason, index, rank: rank(reason.verdict) }))
  .sort((a, b) => a.rank - b.rank || a.index - b.index)
  .map((entry) => entry.reason);

const timeOf = (value) => (value === null || value === undefined ? NaN : Date.parse(value));

// Whether an issue or pull request was open at `tMs`; null means live, where
// every listed item counts. An unreadable timestamp counts as open: it can
// only stop a merge, never enable one.
function openAt(item, tMs) {
  if (tMs === null) return true;
  const created = timeOf(item.createdAt);
  if (!Number.isNaN(created) && created > tMs) return false;
  if (item.closedAt === null || item.closedAt === undefined) return true;
  const closed = timeOf(item.closedAt);
  if (Number.isNaN(closed)) return true;
  return closed > tMs;
}

// The latest run by start time, then by id.
function latestRun(runs) {
  /** @type {CheckRun|null} */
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
 * The required checks of a head: the latest run of each name must have succeeded.
 * @param {string[]} names
 * @param {CheckRun[]|undefined} checkRuns
 * @param {number|null} tMs  the time a replay judges at; null means live
 * @returns {Reason[]}
 */
function checkReasons(names, checkRuns, tMs) {
  const reasons = [];
  for (const name of names) {
    const runs = (checkRuns ?? []).filter((run) => run.name === name && run.app?.slug === ACTIONS_APP_SLUG &&
      (tMs === null || timeOf(run.started_at) <= tMs));
    const run = latestRun(runs);
    if (run === null) {
      reasons.push({ verdict: 'wait:ci', code: 'check-missing', detail: name });
      continue;
    }
    const completedAt = timeOf(run.completed_at);
    const done = run.status === 'completed' && (tMs === null || (!Number.isNaN(completedAt) && completedAt <= tMs));
    if (!done) reasons.push({ verdict: 'wait:ci', code: 'check-running', detail: name });
    else if (run.conclusion === 'success') continue;
    else if (run.conclusion === 'failure') reasons.push({ verdict: 'fix:ci', code: 'check-failed', detail: name });
    else reasons.push({ verdict: 'blocked:check', code: 'check-conclusion', detail: `${name}=${run.conclusion}` });
  }
  return reasons;
}

const NOT_OPEN = Object.freeze({ verdict: 'blocked:not-open', code: 'not-open' });

// What GitHub reports about merging a live pull request, as a reason; null when it is mergeable.
function mergeableReason(pr) {
  if (pr.mergeable === true) return null;
  if (pr.mergeable === false) return { verdict: 'blocked:not-mergeable', code: 'not-mergeable' };
  return { verdict: 'wait:mergeable', code: 'mergeable-unknown' };
}

/**
 * Whether the evidence for a live pull request is good, whoever may merge it: it is open and
 * mergeable, and the required checks and the Codex review pass on its head. It says nothing
 * about authority (lane, holds, draft, halt) or base ancestry, and `merge` does not read it.
 * @param {GateInput} input
 * @returns {{pass: boolean, reasons: Reason[]}} every failed condition, ordered as in a Verdict
 */
export function readEvidence(input) {
  if (input.asOf !== null && input.asOf !== undefined) throw new Error('evidence is read live only');
  const parsed = parseManifest(input.manifestText);
  // Without a valid manifest the required checks and the Codex stance are unknown.
  if (!parsed.ok) return { pass: false, reasons: [{ verdict: 'blocked:manifest', code: parsed.code, detail: parsed.errors[0] }] };
  const { pr } = input;
  const { checks, codex_clean: clean } = parsed.manifest;
  const reasons = sortReasons([
    pr.state === 'open' ? null : { ...NOT_OPEN },
    ...checkReasons(checks, input.checkRuns, null),
    judgeCodex({ headSha: pr.headSha, codex: input.codex, clean }).reason,
    mergeableReason(pr),
  ].filter((reason) => reason !== null));
  return { pass: reasons.length === 0, reasons };
}

/**
 * The change-set conditions: floor, hold paths, mode, binary, content rules and,
 * with a lane, the allowlist and the own report exemption.
 * @param {Manifest} manifest
 * @param {Lane|null} lane         the manifest's lane entry, or null
 * @param {string|null} reportId   the queue item whose own report is exempt, or null
 * @param {FileChange[]} files
 * @param {GateInput['contents']} [contents]
 * @returns {Reason[]} in the order the conditions are found
 */
function changeSetReasons(manifest, lane, reportId, files, contents) {
  const reasons = [];
  const add = (verdict, code, detail) => reasons.push(detail === undefined ? { verdict, code } : { verdict, code, detail });
  for (const f of files) {
    const lower = f.path.toLowerCase();
    if (f.headMode !== null && f.headMode !== '100644') add('hold:owner', 'mode', f.path);
    else if (f.status === 'T') add('hold:owner', 'mode', f.path);
    if (f.headMode === '100644' && f.headHasNul !== false) add('hold:owner', 'binary', f.path);
    // The item's own report is not a floor path and is exempt from the lane's
    // tier checks. Compared exactly, not case-insensitively.
    const ownReport = lane !== null && typeof reportId === 'string' && reportId !== '' && f.path ===`${REPORT_DIR}/${reportId}.md` &&
      (f.status === 'A' || f.status === 'M') && f.headMode === '100644';
    if (!ownReport && FLOOR.some((pattern) => matches(pattern, f.path))) add('hold:owner', 'floor', lower);
    if (manifest.hold_paths.some((pattern) => matches(pattern, f.path))) add('hold:owner', 'hold-path', lower);
    if (lane !== null && !ownReport && !lane.tier.auto.some((pattern) => matches(pattern, f.path))) {
      add('hold:owner', 'not-in-allowlist', lower);
    }
    // Content rules apply to every lane and to the own report,
    // and come after the entry's other reasons. They only add reasons.
    for (const reason of evaluateContentRules(manifest, [f], contents)) add(reason.verdict, reason.code, reason.detail);
  }
  return reasons;
}

// The merge parameters of a `merge` verdict, by the lane's route.
/** @type {(lane: Lane, headSha: string) => NonNullable<Verdict['merge']>} */
const mergeOf = (lane, headSha) => (lane.merge === 'queue'
  ? { route: 'queue', expectedHeadSha: headSha, marker: lane.marker }
  : { method: 'squash', expectedHeadSha: headSha, commitMessage: lane.marker });

// Whether the latest removal from the merge queue was of the current head: some check
// run of the Actions app on the head started no later than the removal. A head pushed
// after the removal has only later runs; a queued head had passing checks before it was
// queued. An unreadable start time counts as earlier: it can only stop a merge.
function removalOfHead(removedAt, checkRuns) {
  return (checkRuns ?? []).some((run) => run.app?.slug === ACTIONS_APP_SLUG && !(timeOf(run.started_at) > removedAt));
}

// The merge queue's own account, by id, login and type: its removals are automatic.
const isQueueBot = (actor) => actor?.id === MERGE_QUEUE_BOT.id && actor?.login === MERGE_QUEUE_BOT.login && actor?.type === 'Bot';

/**
 * The merge-queue conditions of a live, open pull request on a lane that merges through the queue.
 * @param {MergeQueueFacts|undefined} queue
 * @param {CheckRun[]} checkRuns
 * @param {boolean} baseIsAncestor
 * @returns {Reason[]}
 */
function queueReasons(queue, checkRuns, baseIsAncestor) {
  if (typeof queue !== 'object' || queue === null) return [{ verdict: 'blocked:input', code: 'queue-state-missing' }];
  if (queue.inQueue !== false) {
    return [typeof queue.addedAt === 'string'
      ? { verdict: 'wait:queue', code: 'in-merge-queue', detail: `added at ${queue.addedAt}` }
      : { verdict: 'wait:queue', code: 'in-merge-queue' }];
  }
  const removal = queue.removal;
  if (removal === null || removal === undefined) return [];
  // An unreadable time or actor holds: whether the removal was of this head, and why, is unknown.
  const removedAt = timeOf(removal.createdAt);
  const actor = removal.actor;
  if (Number.isNaN(removedAt) || typeof actor?.login !== 'string' || !Number.isSafeInteger(actor?.id)) {
    return [{ verdict: 'hold:owner', code: 'queue-removal-unreadable', detail: JSON.stringify(removal).slice(0, 200) }];
  }
  if (!removalOfHead(removedAt, checkRuns)) return [];
  const detail = `removed by ${actor.login} at ${removal.createdAt}`;
  // The queue removes a pull request on failed or timed-out checks; any other actor dequeued it by hand.
  if (!isQueueBot(actor)) return [{ verdict: 'hold:owner', code: 'queue-dequeued', detail }];
  return [{ verdict: baseIsAncestor ? 'hold:owner' : 'update:base', code: 'queue-failed', detail }];
}

/**
 * @param {GateInput} input
 * @returns {Verdict}
 */
export function evaluate(input) {
  if (input?.schema !== 1) throw new Error('GateInput.schema must be 1');
  const replay = input.asOf !== null && input.asOf !== undefined;
  const tMs = replay ? Date.parse(/** @type {string} */ (input.asOf)) : null;
  if (replay && Number.isNaN(tMs)) throw new Error(`asOf is not a timestamp: ${input.asOf}`);
  const pr = input.pr;
  const limits = [...(input.limits ?? [])];
  const reasons = [];
  const add = (verdict, code, detail) => reasons.push(detail === undefined ? { verdict, code } : { verdict, code, detail });

  const finish = (lane, manifest, codexState) => {
    const sorted = sortReasons(reasons);
    const verdict = sorted.length > 0 ? sorted[0].verdict : 'merge';
    return {
      verdict,
      lane,
      headSha: pr.headSha,
      reasons: sorted,
      merge: verdict === 'merge' ? mergeOf(manifest.lanes[lane], pr.headSha) : null,
      codex: codexState ? { state: codexState.state, code: codexState.code } : { state: 'not-evaluated', code: null },
      limits,
    };
  };

  // Halt.
  for (const issue of input.haltIssues ?? []) {
    if (openAt(issue, tMs)) add('wait:halt', 'halt-issue-open', String(issue.number));
  }

  // Manifest.
  const parsed = parseManifest(input.manifestText);
  if (!parsed.ok) {
    add('blocked:manifest', parsed.code, parsed.errors[0]);
    return finish(null, null, null);
  }
  const { manifest } = parsed;

  // The lane: the manifest's queue lane, for a queue-form head only.
  const queueMatch = QUEUE_BRANCH.exec(pr.headRef);
  const laneName = queueMatch === null ? null : Object.keys(manifest.lanes).find((name) => manifest.lanes[name].kind === 'queue') ?? null;
  const lane = laneName === null ? null : manifest.lanes[laneName];
  const reportId = lane === null || queueMatch === null ? null : queueMatch[1];

  // Freeze.
  if (lane !== null && lane.freeze_while_open) {
    const { head, base } = lane.freeze_while_open;
    for (const p of input.pulls ?? []) {
      if (p.headRef === head && p.baseRef === base && openAt(p, tMs)) add('wait:freeze', 'promotion-open', String(p.number));
    }
  }

  // Origin and state.
  if (typeof pr.headRepo !== 'string' || pr.headRepo.toLowerCase() !== String(input.repo).toLowerCase()) {
    add('hold:owner', 'fork');
  }
  if (!replay && pr.state !== 'open') add(NOT_OPEN.verdict, NOT_OPEN.code);
  if (input.files.length === 0) add('blocked:empty-diff', 'empty-diff');
  for (const f of input.files) {
    if (!f.pathBytesOk) add('blocked:input', 'path-encoding', f.path);
  }

  // Lane and base.
  if (lane === null) {
    add('hold:owner', 'no-lane');
  } else {
    if (pr.baseRef !== lane.base) add('hold:owner', 'base-mismatch', `${pr.baseRef} != ${lane.base}`);
    if (!lane.auto_merge) add('hold:owner', 'auto-merge-off');
  }

  // Queue item.
  if (lane !== null) {
    if (typeof input.queueItemText !== 'string') {
      add('hold:owner', 'queue-item-missing');
    } else {
      const merge = readMergeField(input.queueItemText);
      if (!merge.ok) add('hold:owner', 'queue-item-unreadable');
      else if (merge.value === 'owner') add('hold:owner', 'queue-merge-owner');
    }
  }

  // Change set.
  for (const reason of changeSetReasons(manifest, lane, reportId, input.files, input.contents)) add(reason.verdict, reason.code, reason.detail);

  // Checks.
  for (const reason of checkReasons(manifest.checks, input.checkRuns, tMs)) add(reason.verdict, reason.code, reason.detail);

  // Codex.
  const { state: codexState, reason: codex } = judgeCodex({
    headSha: pr.headSha, codex: input.codex, clean: manifest.codex_clean, asOf: replay ? input.asOf : null,
  });
  if (codexState.editedAfterAsOf) limits.push('codex-edited-after-merge');
  if (codex !== null) add(codex.verdict, codex.code, codex.detail);
  // Ancestry and mergeability. The merge queue builds a pull request on top of the
  // base itself, so on a lane that merges through it a stale base alone is no reason.
  const queueRoute = lane !== null && lane.merge === 'queue';
  if (!input.baseIsAncestor && (!queueRoute || (!replay && pr.mergeable === false))) add('update:base', 'base-not-ancestor');
  if (!replay) {
    // A conflict on a stale base is reported as the stale base above.
    const reason = mergeableReason(pr);
    if (reason !== null && (pr.mergeable !== false || input.baseIsAncestor)) add(reason.verdict, reason.code);
  }

  // Merge queue: live only, on an open pull request of a lane that merges through it.
  if (queueRoute && !replay && pr.state === 'open') {
    for (const reason of queueReasons(input.mergeQueue, input.checkRuns, input.baseIsAncestor)) add(reason.verdict, reason.code, reason.detail);
  }

  // Owner signals.
  if (pr.draft !== false) add('hold:owner', 'draft');
  const title = typeof pr.title === 'string' ? pr.title.toLowerCase() : null;
  if (title === null || title.includes('[failed]') || title.includes('[needs-decision]')) {
    add('hold:owner', 'title-marker');
  }

  // Fix-round cap. It only adds a hold, judged on the winner of the whole uncapped evaluation.
  const winner = sortReasons(reasons)[0]?.verdict;
  if (lane !== null && typeof lane.max_fix_rounds === 'number' && typeof input.firstParentLog === 'string' &&
      (winner === 'fix:ci' || winner === 'fix:codex')) {
    const fixRounds = input.firstParentLog.split('\n').filter((line) => line.startsWith('Review-fix-round:')).length;
    if (fixRounds >= lane.max_fix_rounds) add('hold:owner', 'fix-round-cap', `${fixRounds} >= ${lane.max_fix_rounds}`);
  }

  return finish(laneName, manifest, codexState);
}
