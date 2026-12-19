// The verdict function.
// Pure: no I/O, no clock, no randomness, no environment reads. It never
// mutates its input.
import { FLOOR, QUEUE_BRANCH, REPORT_DIR, VERDICT_ORDER } from './constants.js';
import { batchEvidence, landedReason } from './batch.js';
import { checkState, timeOf } from './checks.js';
import { matches } from './glob.js';
import { evaluateContentRules } from './content.js';
import { parseManifest } from './manifest.js';
import { readMergeField } from './queue.js';
import { readCodexState, codexReason } from './codex.js';

/**
 * @typedef {object} GateInput
 * @property {1} schema
 * @property {string} repo                 'owner/name'; compared case-insensitively
 * @property {string|null} manifestText    raw manifest text; null if the file does not exist
 * @property {string|null} callerLane      lane passed by a procedure call; null otherwise
 * @property {{commitMessage: string|null, selfMarker?: boolean}|null} [titleLane]  select the caller lane by title prefix; commitMessage is the hook's merge call message; `selfMarker` (the `merge` command) stands for a message that is exactly the selected lane's marker
 * @property {string|null} asOf            ISO 8601 UTC merge time for replay; null for live
 * @property {PullFacts} pr
 * @property {FileChange[]} files          merge-base..head, from git; on batch evidence the batch's `change` is judged as well
 * @property {string} baseSha              live: tip of pr.baseRef; replay: first parent of the merge commit
 * @property {boolean} baseIsAncestor
 * @property {import('./batch.js').BatchFacts|null} [batch] read only for a queue lane that sets max_batch
 * @property {string|null} [queueItemText] present only when headRef matches QUEUE_BRANCH; null if the file is absent at baseSha; the core reads it only when the lane is the queue lane
 * @property {Record<string, {base: ContentSide, head: ContentSide}>} [contents]
 *           keyed by the diff path; present exactly for the paths contentTargets(manifest, files) returns
 * @property {object[]} checkRuns          REST check runs on headSha: id, name, app.slug, status, conclusion, started_at, completed_at
 * @property {{comments: object[], reviewComments: object[], reviews: object[]}} codex
 *           REST issue comments (id, user.id, user.login, body, created_at, updated_at),
 *           review comments (+ commit_id, original_commit_id, in_reply_to_id),
 *           reviews (id, user, body, state, commit_id, submitted_at)
 * @property {{number: number, createdAt: string, closedAt: string|null}[]} haltIssues
 *           live: the open issues carrying HALT_LABEL; replay: those carrying it now, any state
 * @property {{number: number, headRef: string, headRepo: string, baseRef: string, createdAt: string, closedAt: string|null}[]} pulls
 *           live: open pull requests; replay: candidates for the freeze, any state
 * @property {string|null} [firstParentLog] output of `git log --first-parent --format=%B <merge base>..<head>`; read only when a lane sets max_fix_rounds; missing means no count
 * @property {string|null} mergeMessage    replay only: the merge commit's message; null for live
 * @property {string|null} [mergeCommit]   replay only: the merge commit's SHA, for the CLI output; the core does not read it
 * @property {string[]} limits             facts the collector could not establish as of asOf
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

/**
 * @typedef {object} Verdict
 * @property {string} verdict              'merge', 'hold:owner', 'hold:strong-review', 'fix:ci', 'fix:codex',
 *                                         'update:base', 'test:batch', 'wait:<what>' or 'blocked:<why>'
 * @property {string|null} lane
 * @property {string} headSha
 * @property {Reason[]} reasons            every failed condition, sorted by VERDICT_ORDER, stable within a class
 * @property {{method: 'squash', expectedHeadSha: string, commitMessage: string, batch?: string}|null} merge
 *                                         non-null only when verdict is 'merge'; `batch` is the batch test commit
 *                                         that stands for the base, present only when the head does not contain it
 * @property {{state: string, code: string|null}} codex
 * @property {string[]} limits             input.limits plus the core's own (for example 'codex-edited-after-merge')
 */

const rank = (verdict) => {
  let cls = verdict;
  if (verdict.startsWith('blocked:')) cls = 'blocked';
  else if (verdict.startsWith('wait:') && verdict !== 'wait:halt' && verdict !== 'wait:freeze' && verdict !== 'wait:batch') cls = 'wait';
  const index = VERDICT_ORDER.indexOf(cls);
  if (index === -1) throw new Error(`verdict outside the precedence list: ${verdict}`);
  return index;
};

// Reasons sorted by VERDICT_ORDER, stable within a class.
const sortReasons = (reasons) => reasons
  .map((reason, index) => ({ reason, index, rank: rank(reason.verdict) }))
  .sort((a, b) => a.rank - b.rank || a.index - b.index)
  .map((entry) => entry.reason);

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

/**
 * An empty diff, and a path whose bytes are not valid UTF-8. Shared by `evaluate` and `evaluatePaths`.
 * @param {FileChange[]} files
 * @returns {Reason[]}
 */
function diffReasons(files) {
  const reasons = [];
  if (files.length === 0) reasons.push({ verdict: 'blocked:empty-diff', code: 'empty-diff' });
  for (const f of files) {
    if (!f.pathBytesOk) reasons.push({ verdict: 'blocked:input', code: 'path-encoding', detail: f.path });
  }
  return reasons;
}

/**
 * The change-set conditions: floor, hold paths, mode, binary, content rules and,
 * with a lane, strong-review routing, the allowlist, the line budget and the own
 * report exemption. Shared by `evaluate` and `evaluatePaths`.
 * @param {object} manifest
 * @param {object|null} lane       the manifest's lane entry, or null
 * @param {string|null} reportId   the queue item whose own report is exempt, or null
 * @param {FileChange[]} files
 * @param {object} [contents]
 * @returns {Reason[]} in the order the conditions are found
 */
function changeSetReasons(manifest, lane, reportId, files, contents) {
  const reasons = [];
  const add = (verdict, code, detail) => reasons.push(detail === undefined ? { verdict, code } : { verdict, code, detail });
  const isQueue = lane !== null && lane.kind === 'queue';
  let changed = 0;
  for (const f of files) {
    const lower = f.path.toLowerCase();
    if (f.headMode !== null && f.headMode !== '100644') add('hold:owner', 'mode', f.path);
    else if (f.status === 'T') add('hold:owner', 'mode', f.path);
    if (f.headMode === '100644' && f.headHasNul !== false) add('hold:owner', 'binary', f.path);
    // The item's own report is not a floor path and is exempt from the lane's
    // tier checks. Compared exactly, not case-insensitively.
    const ownReport = isQueue && typeof reportId === 'string' && reportId !== '' && f.path ===`${REPORT_DIR}/${reportId}.md` &&
      (f.status === 'A' || f.status === 'M') && f.headMode === '100644';
    if (!ownReport && FLOOR.some((pattern) => matches(pattern, f.path))) add('hold:owner', 'floor', lower);
    if (manifest.hold_paths.some((pattern) => matches(pattern, f.path))) add('hold:owner', 'hold-path', lower);
    if (lane !== null && !ownReport) {
      if (lane.tier.strong_review.some((pattern) => matches(pattern, f.path))) add('hold:strong-review', 'strong-review-path', lower);
      if (lane.tier.default === 'hold' && !lane.tier.auto.some((pattern) => matches(pattern, f.path))) {
        add('hold:owner', 'not-in-allowlist', lower);
      }
    }
    // Content rules apply to every lane and to the own report,
    // and come after the entry's other reasons. They only add reasons.
    for (const reason of evaluateContentRules(manifest, [f], contents)) add(reason.verdict, reason.code, reason.detail);
    changed += (f.added ?? 0) + (f.deleted ?? 0);
  }
  if (lane !== null && lane.max_changed_lines !== null && changed > lane.max_changed_lines) {
    add('hold:owner', 'too-large', `${changed} > ${lane.max_changed_lines}`);
  }
  return reasons;
}

/**
 * @param {GateInput} input
 * @returns {Verdict}
 */
export function evaluate(input) {
  if (input?.schema !== 1) throw new Error('GateInput.schema must be 1');
  const replay = input.asOf !== null && input.asOf !== undefined;
  const tMs = replay ? Date.parse(input.asOf) : null;
  if (replay && Number.isNaN(tMs)) throw new Error(`asOf is not a timestamp: ${input.asOf}`);
  const pr = input.pr;
  const limits = [...(input.limits ?? [])];
  const reasons = [];
  const add = (verdict, code, detail) => reasons.push(detail === undefined ? { verdict, code } : { verdict, code, detail });

  let batchCommit = null;
  const finish = (lane, manifest, codexState) => {
    const sorted = sortReasons(reasons);
    const verdict = sorted.length > 0 ? sorted[0].verdict : 'merge';
    return {
      verdict,
      lane,
      headSha: pr.headSha,
      reasons: sorted,
      merge: verdict === 'merge'
        ? { method: 'squash', expectedHeadSha: pr.headSha, commitMessage: manifest.lanes[lane].marker, ...(batchCommit === null ? {} : { batch: batchCommit }) }
        : null,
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

  // A queue-form head counts only when the manifest declares a queue lane.
  const laneNames = Object.keys(manifest.lanes);
  const queueName = laneNames.find((name) => manifest.lanes[name].kind === 'queue') ?? null;
  const queueMatch = QUEUE_BRANCH.exec(pr.headRef);
  const laneReasons = [];
  let laneName = null;
  let laneBlocked = false;
  if (queueMatch !== null && queueName !== null) {
    laneName = queueName;
    if (input.callerLane !== null && input.callerLane !== undefined && input.callerLane !== queueName) {
      laneReasons.push(['blocked:lane', 'lane-conflict', String(input.callerLane)]);
      laneBlocked = true;
    }
  } else if (input.callerLane !== null && input.callerLane !== undefined) {
    if (Object.hasOwn(manifest.lanes, input.callerLane) && manifest.lanes[input.callerLane].kind === 'caller') {
      laneName = input.callerLane;
    } else {
      laneReasons.push(['blocked:lane', 'unknown-lane', String(input.callerLane)]);
      laneBlocked = true;
    }
  } else if (input.titleLane && queueMatch === null && typeof pr.title === 'string') {
    // Hook and `merge`: the title only selects among the manifest's own caller lanes.
    const hits = laneNames.filter((name) => {
      const prefix = manifest.lanes[name].title_prefix;
      return manifest.lanes[name].kind === 'caller' && typeof prefix === 'string' && pr.title.startsWith(prefix);
    });
    if (hits.length === 1) {
      laneName = hits[0];
      const message = input.titleLane.selfMarker === true ? manifest.lanes[laneName].marker : input.titleLane.commitMessage;
      const lines = typeof message === 'string' ? message.split('\n').map((l) => l.replace(/\r$/, '')) : [];
      // Replay needs exactly one caller lane marker, so a second one is ambiguous.
      const markers = laneNames.filter((name) => manifest.lanes[name].kind === 'caller' && lines.includes(manifest.lanes[name].marker));
      if (markers.length !== 1 || markers[0] !== laneName) laneReasons.push(['hold:owner', 'lane-marker-mismatch', laneName]);
    }
  } else if (replay && typeof input.mergeMessage === 'string') {
    // Replay has no caller: the merge commit's marker line names the lane. A
    // marker that does not name exactly one caller lane gives no lane.
    const lines = input.mergeMessage.split('\n');
    const hits = laneNames.filter((name) => manifest.lanes[name].kind === 'caller' && lines.includes(manifest.lanes[name].marker));
    if (hits.length === 1) laneName = hits[0];
  }
  if (laneBlocked) laneName = null;
  const lane = laneName === null ? null : manifest.lanes[laneName];
  const isQueue = lane !== null && lane.kind === 'queue';
  const reportId = isQueue ? queueMatch[1] : null;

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
  if (!replay && pr.state !== 'open') add('blocked:not-open', 'not-open');
  const own = diffReasons(input.files);
  for (const reason of own) add(reason.verdict, reason.code, reason.detail);

  // Lane and base.
  for (const [verdict, code, detail] of laneReasons) add(verdict, code, detail);
  if (laneName === null && !laneBlocked) add('hold:owner', 'no-lane');
  if (lane !== null) {
    if (pr.baseRef !== lane.base) add('hold:owner', 'base-mismatch', `${pr.baseRef} != ${lane.base}`);
    if (!lane.auto_merge) add('hold:owner', 'auto-merge-off');
  }

  // Queue item.
  if (isQueue) {
    if (typeof input.queueItemText !== 'string') {
      add('hold:owner', 'queue-item-missing');
    } else {
      const merge = readMergeField(input.queueItemText);
      if (!merge.ok) add('hold:owner', 'queue-item-unreadable');
      else if (merge.value === 'owner') add('hold:owner', 'queue-merge-owner');
    }
  }

  // Change set.
  const ownChange = changeSetReasons(manifest, lane, reportId, input.files, input.contents);
  for (const reason of ownChange) add(reason.verdict, reason.code, reason.detail);
  own.push(...ownChange);

  // Checks.
  if (manifest.checks === 'none') {
    add('hold:owner', 'checks-none');
  } else {
    for (const name of manifest.checks) {
      const check = checkState(input.checkRuns, name, tMs);
      if (check.state === 'missing') add('wait:ci', 'check-missing', name);
      else if (check.state === 'running') add('wait:ci', 'check-running', name);
      else if (check.state === 'failure') add('fix:ci', 'check-failed', name);
      else if (check.state === 'other') add('blocked:check', 'check-conclusion', `${name}=${check.conclusion}`);
    }
  }

  // Codex.
  const codexState = readCodexState({
    headSha: pr.headSha,
    comments: input.codex.comments,
    reviewComments: input.codex.reviewComments,
    reviews: input.codex.reviews,
    asOf: replay ? input.asOf : null,
  });
  if (codexState.editedAfterAsOf) limits.push('codex-edited-after-merge');
  const codex = codexReason(codexState, manifest.codex_clean);
  if (codex !== null) add(codex.verdict, codex.code, codex.detail);
  // Ancestry and mergeability. On a queue lane with `max_batch`, a head that does
  // not contain the base tip but merges cleanly needs a batch test, not an update.
  const batching = isQueue && typeof lane.max_batch === 'number';
  if (!input.baseIsAncestor) {
    if (!batching || (!replay && pr.mergeable === false)) {
      add('update:base', 'base-not-ancestor');
    } else {
      const evidence = batchEvidence({ batch: input.batch, headSha: pr.headSha, checks: manifest.checks, tMs, replay });
      if (evidence.reason === null) {
        batchCommit = evidence.commit;
        // The files above are merge-base..head, but what lands is the head's step in the
        // batch: the same conditions are judged on that change, so that an edit the merge
        // carried to another path or another section is held like any other.
        const { change } = evidence;
        if (change === null || typeof change !== 'object' || !Array.isArray(change.files)) {
          add('blocked:batch', 'batch-change-missing', evidence.commit);
        } else {
          const same = (a, b) => a.verdict === b.verdict && a.code === b.code && a.detail === b.detail;
          const landing = [...diffReasons(change.files), ...changeSetReasons(manifest, lane, reportId, change.files, change.contents)];
          for (const reason of landing) {
            if (own.some((o) => same(o, reason))) continue;
            const what = reason.detail === undefined ? reason.code : `${reason.code} ${reason.detail}`;
            add(reason.verdict, 'batch-step-rule', `${what} on ${evidence.commit}`);
          }
        }
      } else {
        add(evidence.reason.verdict, evidence.reason.code, evidence.reason.detail);
      }
    }
  }
  if (batching && !replay) {
    const landed = landedReason(input.batch);
    if (landed !== null) add(landed.verdict, landed.code, landed.detail);
  }
  if (!replay) {
    if (pr.mergeable === false && input.baseIsAncestor) add('blocked:not-mergeable', 'not-mergeable');
    else if (pr.mergeable !== true && pr.mergeable !== false) add('wait:mergeable', 'mergeable-unknown');
  }

  // Owner signals.
  if (pr.draft !== false) add('hold:owner', 'draft');
  const title = typeof pr.title === 'string' ? pr.title.toLowerCase() : null;
  if (title === null || title.includes('[failed]') || title.includes('[needs-decision]')) {
    add('hold:owner', 'title-marker');
  }

  // Caps. Each only adds a hold, judged on the winner of the whole uncapped evaluation.
  const winner = sortReasons(reasons)[0]?.verdict;
  if (lane !== null && typeof lane.max_review_requests === 'number' && winner === 'fix:codex') {
    const requests = (input.codex.comments ?? []).filter((c) => typeof c.body === 'string' && c.body.trim() === '@codex review' &&
      (!replay || !(Date.parse(c.created_at) > tMs))).length;
    if (requests >= lane.max_review_requests) add('hold:owner', 'review-cap', `${requests} >= ${lane.max_review_requests}`);
  }
  if (lane !== null && typeof lane.max_fix_rounds === 'number' && typeof input.firstParentLog === 'string' &&
      (winner === 'fix:ci' || winner === 'fix:codex')) {
    const fixRounds = input.firstParentLog.split('\n').filter((line) => line.startsWith('Review-fix-round:')).length;
    if (fixRounds >= lane.max_fix_rounds) add('hold:owner', 'fix-round-cap', `${fixRounds} >= ${lane.max_fix_rounds}`);
  }

  return finish(laneName, manifest, codexState);
}

/**
 * The change-set conditions of `evaluate` for a change that has no pull request.
 * Nothing else is evaluated, and the result is never `merge`.
 * @param {{manifestText: string|null, lane: string|null, item: string|null, files: FileChange[], contents?: object}} input
 * @returns {{result: string, lane: string|null, reasons: Reason[]} | {usage: string}}
 *          `usage` when `item` is given and the lane is not a queue lane of the manifest
 */
export function evaluatePaths(input) {
  const parsed = parseManifest(input.manifestText);
  if (!parsed.ok) {
    return { result: 'blocked:manifest', lane: null, reasons: [{ verdict: 'blocked:manifest', code: parsed.code, detail: parsed.errors[0] }] };
  }
  const { manifest } = parsed;
  const reasons = [];
  let lane = null;
  if (input.lane !== null) {
    if (Object.hasOwn(manifest.lanes, input.lane)) lane = manifest.lanes[input.lane];
    else reasons.push({ verdict: 'blocked:lane', code: 'unknown-lane', detail: input.lane });
  }
  if (input.item !== null && lane !== null && lane.kind !== 'queue') return { usage: '--item needs a queue lane' };
  reasons.push(...diffReasons(input.files));
  reasons.push(...changeSetReasons(manifest, lane, input.item, input.files, input.contents));
  const sorted = sortReasons(reasons);
  return { result: sorted.length > 0 ? sorted[0].verdict : 'clear', lane: lane === null ? null : input.lane, reasons: sorted };
}
