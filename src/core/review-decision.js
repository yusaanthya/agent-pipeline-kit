// Offline advice for an interactive review. Policy and intent come from the
// operator. No pull request text can supply either of them.
import { judgeCodex } from './codex.js';
import { NO_BLOCKING } from './constants.js';
import { matches, validatePattern } from './glob.js';

const sha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const name = (v) => typeof v === 'string' && v.trim() !== '' && !/[\0\r\n]/.test(v);
const path = (v) => name(v) && !v.includes('\\') && v.split('/').every((part) => !['', '.', '..'].includes(part));
const list = (v, valid) => Array.isArray(v) && v.every(valid);

function identity(s) {
  return {
    repo: path(s?.repo) && /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(s.repo) ? s.repo : null,
    number: count(s?.number) && s.number > 0 ? s.number : null,
    headSha: sha(s?.headSha) ? s.headSha : null,
    baseSha: sha(s?.baseSha) ? s.baseSha : null,
  };
}

function validPolicy(policy) {
  return path(policy?.baseRef) && /^[a-z0-9._/-]+$/i.test(policy.baseRef) &&
    !policy.baseRef.startsWith('-') && !policy.baseRef.includes('..') &&
    list(policy.ownerOnly, (pattern) => path(pattern) && validatePattern(pattern) === null) &&
    list(policy.requiredChecks, name) && policy.requiredChecks.length > 0 &&
    new Set(policy.requiredChecks).size === policy.requiredChecks.length &&
    // The manifest's field and value. Absent means strict: any finding needs a fix.
    (policy.codex_clean === undefined || policy.codex_clean === NO_BLOCKING);
}

// Require the REST fields used for attribution and finding classification.
function validCodex(codex) {
  const item = (v) => Number.isSafeInteger(v?.user?.id) && v.user.id > 0 && name(v.user.login) && typeof v.body === 'string';
  return list(codex?.comments, item) &&
    list(codex.reviewComments, (v) => item(v) && sha(v.commit_id) && sha(v.original_commit_id) &&
      (v.in_reply_to_id == null || (Number.isSafeInteger(v.in_reply_to_id) && v.in_reply_to_id > 0))) &&
    list(codex.reviews, (v) => item(v) && sha(v.commit_id) &&
      ['APPROVED', 'COMMENTED', 'CHANGES_REQUESTED', 'DISMISSED', 'PENDING'].includes(v.state));
}

function invalidInput(s) {
  if (!validPolicy(s.policy)) return 'invalid-policy';
  if (s.baseRef !== s.policy.baseRef) return 'base-mismatch';
  if (!list(s.files, path) || s.files.length === 0) return 'invalid-files';
  if (!['review', 'merge'].includes(s.intent)) return 'invalid-intent';
  if (typeof s.draft !== 'boolean' || ![true, false, null].includes(s.mergeable)) return 'invalid-pr';
  if (s.review != null && !(sha(s.review.headSha) && sha(s.review.baseSha) && count(s.review.blockers))) return 'invalid-review';
  if (!['satisfied', 'pending', 'changes_requested'].includes(s.approvals)) return 'invalid-approvals';
  if (!count(s.unresolvedThreads)) return 'invalid-threads';
  if (!list(s.checks, (c) => name(c?.name) && sha(c.headSha) && ['success', 'pending', 'failure'].includes(c.status))) {
    return 'invalid-checks';
  }
  if (!validCodex(s.codex)) return 'invalid-codex';
  return null;
}

/** Pure recommendation for a schema 1 snapshot. Even 'ready' performs no action. */
export function decide(snapshot) {
  const id = identity(snapshot);
  const stop = (action, reason) => ({ ...id, action, evidence: action, authority: 'unknown', reasons: [reason] });
  if (snapshot?.schema !== 1 || Object.values(id).includes(null)) return stop('blocked', 'invalid-snapshot');
  if (snapshot.complete !== true) return stop('blocked', 'incomplete');
  if (['merged', 'closed'].includes(snapshot.state)) return stop('stop', snapshot.state);
  if (snapshot.state !== 'open') return stop('blocked', 'invalid-state');
  const invalid = invalidInput(snapshot);
  if (invalid) return stop('blocked', invalid);

  const { policy, files, review, checks, codex, headSha, baseSha } = snapshot;
  const ownerOnly = files.some((file) => policy.ownerOnly.some((glob) => matches(glob, file)));
  const authority = ownerOnly ? 'owner_only' : snapshot.intent === 'review' ? 'review_only' : 'requested';
  const blocked = [], revisit = [], fix = [], wait = [], handoff = [];
  if (!review) revisit.push('review-missing');
  else {
    if (review.headSha !== headSha) revisit.push('head-changed');
    if (review.baseSha !== baseSha) revisit.push('base-changed');
    if (!revisit.length && review.blockers) fix.push('review-blockers');
  }
  if (snapshot.unresolvedThreads) fix.push('unresolved-threads');
  if (snapshot.approvals === 'changes_requested') fix.push('changes-requested');
  if (snapshot.approvals === 'pending') wait.push('approvals-pending');
  if (snapshot.mergeable === false) fix.push('merge-conflict');
  if (snapshot.mergeable === null) wait.push('mergeable-unknown');

  for (const name of policy.requiredChecks) {
    const runs = checks.filter((c) => c.name === name && c.headSha === headSha);
    if (!runs.length) wait.push(`check-missing:${name}`);
    else if (runs.length > 1) blocked.push(`check-ambiguous:${name}`);
    else if (runs[0].status === 'failure') fix.push(`check-failed:${name}`);
    else if (runs[0].status === 'pending') wait.push(`check-pending:${name}`);
  }
  const { reason } = judgeCodex({ headSha, codex, clean: policy.codex_clean });
  if (reason !== null) ({ 'wait:codex': wait, 'fix:codex': fix, 'blocked:codex': blocked })[reason.verdict].push(`codex-${reason.code}`);

  if (ownerOnly) handoff.push('owner-only');
  if (snapshot.intent === 'review') handoff.push('review-only');
  if (snapshot.draft) handoff.push('draft');
  const evidence = blocked.length ? 'blocked' : revisit.length ? 'review' : fix.length ? 'fix' : wait.length ? 'wait' : 'pass';
  const action = evidence !== 'pass' ? evidence : handoff.length ? 'handoff' : 'ready';
  return { ...id, action, evidence, authority, reasons: [...blocked, ...revisit, ...fix, ...wait, ...handoff] };
}
