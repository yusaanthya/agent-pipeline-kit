#!/usr/bin/env node
// agent-pipeline-gate: evaluate | replay | backtest | merge | tend | pick | audit.
import { readFile as fsReadFile, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect as realCollect, collectAudit, collectPick, collectTend } from './collect/collect.js';
import { makeGithub } from './collect/github.js';
import { isRefName } from './collect/git.js';
import { run as realRun } from './collect/proc.js';
import { auditBase } from './core/audit.js';
import { parseManifest } from './core/manifest.js';
import { pick } from './core/pick.js';
import { tendPulls, tendStep } from './core/tend.js';
import { evaluate, readEvidence } from './core/verdict.js';

const USAGE = [
  'usage: agent-pipeline-gate evaluate --repo OWNER/NAME --pr N --repo-dir DIR [--manifest FILE]',
  '       agent-pipeline-gate replay   --repo OWNER/NAME --pr N --repo-dir DIR [--manifest FILE]',
  '       agent-pipeline-gate backtest --repo OWNER/NAME --repo-dir DIR --since ISO --until ISO [--base BRANCH] [--manifest FILE]',
  '       agent-pipeline-gate merge --repo OWNER/NAME --pr N --repo-dir DIR',
  '       agent-pipeline-gate tend --repo OWNER/NAME --repo-dir DIR',
  '       agent-pipeline-gate pick --repo OWNER/NAME --repo-dir DIR',
  '       agent-pipeline-gate audit --repo OWNER/NAME --base BRANCH --from SHA',
];

export const COMMANDS = {
  evaluate: { required: ['repo', 'pr', 'repo-dir'], optional: ['manifest'] },
  replay: { required: ['repo', 'pr', 'repo-dir'], optional: ['manifest'] },
  backtest: { required: ['repo', 'repo-dir', 'since', 'until'], optional: ['base', 'manifest'] },
  merge: { required: ['repo', 'pr', 'repo-dir'], optional: [] },
  tend: { required: ['repo', 'repo-dir'], optional: [] },
  pick: { required: ['repo', 'repo-dir'], optional: [] },
  audit: { required: ['repo', 'base', 'from'], optional: [] },
};

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

const isRepo = (repo) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) && !repo.split('/').some((p) => p === '.' || p === '..');

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = Object.hasOwn(COMMANDS, command ?? '') ? COMMANDS[command] : null;
  if (spec === null) throw new UsageError(`unknown command: ${command ?? '(none)'}`);
  const allowed = [...spec.required, ...spec.optional];
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    if (!flag.startsWith('--') || !allowed.includes(flag.slice(2))) throw new UsageError(`unknown option: ${flag}`);
    const name = flag.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`missing value for ${flag}`);
    if (Object.hasOwn(opts, name)) throw new UsageError(`duplicate option: ${flag}`);
    opts[name] = value;
  }
  for (const name of spec.required) {
    if (!Object.hasOwn(opts, name)) throw new UsageError(`missing option: --${name}`);
  }
  if (Object.hasOwn(opts, 'repo') && !isRepo(opts.repo)) throw new UsageError('--repo must be OWNER/NAME');
  if (Object.hasOwn(opts, 'pr') && !(/^[1-9]\d*$/.test(opts.pr) && Number.isSafeInteger(Number(opts.pr)))) {
    throw new UsageError('--pr must be a positive integer');
  }
  if (Object.hasOwn(opts, 'base') && !isRefName(opts.base)) throw new UsageError('--base is not a valid branch name');
  if (Object.hasOwn(opts, 'from') && !/^[0-9a-f]{40}$/.test(opts.from)) throw new UsageError('--from must be a full 40-character commit SHA');
  for (const name of ['since', 'until']) {
    if (Object.hasOwn(opts, name) && !(DATE.test(opts[name]) && !Number.isNaN(Date.parse(opts[name])))) {
      throw new UsageError(`--${name} must be an ISO 8601 date or timestamp`);
    }
  }
  if (command === 'backtest' && !(Date.parse(opts.since) < Date.parse(opts.until))) {
    throw new UsageError('--since must be before --until');
  }
  return { command, opts };
}

const markerOf = (message) => {
  if (typeof message !== 'string') return null;
  const line = message.split('\n').find((l) => l.startsWith('Auto-Merged-By:'));
  return line === undefined ? null : line.replace(/\r$/, '');
};

async function kitCommit(run, cliDir) {
  try {
    const result = await run('git', ['-C', cliDir, 'rev-parse', 'HEAD']);
    const sha = result.stdout.toString('utf8').trim();
    return result.code === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : 'unknown';
  } catch {
    return 'unknown';
  }
}

const failure = (detail) => ({
  verdict: 'blocked:input',
  lane: null,
  headSha: null,
  reasons: [{ verdict: 'blocked:input', code: 'collect-failed', detail }],
  merge: null,
  codex: { state: 'not-evaluated', code: null },
  limits: [],
});

// Collects and evaluates one pull request. Any throw is a blocked:input result.
async function gate(options, io) {
  try {
    const input = await io.collect(options, { run: io.run, readFile: io.readFile });
    return { result: evaluate(input), input };
  } catch (error) {
    return { result: failure(String(error?.message ?? error)), input: null };
  }
}

async function runOne(command, opts, io, kit) {
  const { result, input } = await gate({
    repo: opts.repo,
    prNumber: Number(opts.pr),
    repoDir: opts['repo-dir'],
    replay: command === 'replay',
    manifestFile: opts.manifest ?? null,
  }, io);
  /** @type {Record<string, unknown>} */
  const out = { ...result, kit };
  if (command === 'evaluate') {
    out.evidence = input === null ? { pass: false, reasons: result.reasons } : readEvidence(input);
    out.baseIsAncestor = input?.baseIsAncestor ?? null;
  }
  if (command === 'replay') {
    out.mergeCommit = input?.mergeCommit ?? null;
    out.mergedAt = input?.asOf ?? null;
    out.marker = markerOf(input?.mergeMessage);
  }
  io.out(JSON.stringify(out));
  return result.verdict === 'merge' ? 0 : 1;
}

async function runBacktest(opts, io, kit) {
  const since = Date.parse(opts.since);
  const until = Date.parse(opts.until);
  let merged;
  try {
    const gh = makeGithub(io.run);
    const base = Object.hasOwn(opts, 'base') ? `&base=${encodeURIComponent(opts.base)}` : '';
    const closed = await gh.paginate(`/repos/${opts.repo}/pulls?state=closed&sort=updated&direction=desc${base}`);
    merged = closed
      .filter((p) => typeof p.merged_at === 'string' && Date.parse(p.merged_at) >= since && Date.parse(p.merged_at) < until)
      .sort((a, b) => Date.parse(a.merged_at) - Date.parse(b.merged_at) || a.number - b.number);
  } catch (error) {
    io.out(JSON.stringify({ error: 'collect-failed', detail: String(error?.message ?? error) }));
    return 1;
  }
  const byVerdict = {};
  const anomalies = [];
  const unmarkedNotMerge = [];
  for (const pull of merged) {
    const { result, input } = await gate({
      repo: opts.repo, prNumber: pull.number, repoDir: opts['repo-dir'], replay: true, manifestFile: opts.manifest ?? null,
    }, io);
    const marker = input === null ? null : markerOf(input.mergeMessage);
    io.out(JSON.stringify({
      repo: opts.repo,
      pr: pull.number,
      mergedAt: pull.merged_at,
      mergeCommit: input?.mergeCommit ?? pull.merge_commit_sha ?? null,
      marker,
      verdict: result.verdict,
      reasons: result.reasons,
      limits: result.limits,
    }));
    byVerdict[result.verdict] = (byVerdict[result.verdict] ?? 0) + 1;
    if (result.verdict !== 'merge') {
      // A pull request whose replay failed has an unknown marker: it is listed
      // in both lists so that nothing is hidden.
      if (input === null || marker !== null) anomalies.push(pull.number);
      if (input === null || marker === null) unmarkedNotMerge.push(pull.number);
    }
  }
  io.out(JSON.stringify({ summary: { total: merged.length, byVerdict, anomalies, unmarkedNotMerge, kit } }));
  return 0;
}

// Evaluates a pull request as `evaluate` does, and squash-merges it with the lane's
// marker when the verdict is `merge` and this kit checkout is the commit the manifest
// pins; on a lane that merges through the merge queue, it enqueues the pull request
// instead. One write, no retry; any other case writes nothing.
async function runMerge(opts, io, kit) {
  const { result, input } = await gate({
    repo: opts.repo,
    prNumber: Number(opts.pr),
    repoDir: opts['repo-dir'],
    replay: false,
    manifestFile: null,
  }, io);
  const refuse = (extra = {}) => {
    io.out(JSON.stringify({ ...result, kit, merged: false, ...extra }));
    return 1;
  };
  if (result.verdict !== 'merge' || result.merge === null) return refuse();
  const parsed = parseManifest(input.manifestText);
  const pinned = parsed.ok ? parsed.manifest.kit : undefined;
  if (kit !== pinned) return refuse({ reason: 'kit-mismatch', detail: `the kit checkout is ${kit}, the manifest pins ${pinned}` });
  if (result.merge.route === 'queue') return enqueue(opts, io, result, input.mergeQueue, refuse, kit);
  const { method, expectedHeadSha, commitMessage } = result.merge;
  let response;
  try {
    response = await makeGithub(io.run).mergePull(opts.repo, Number(opts.pr), {
      method, sha: expectedHeadSha, title: `${input.pr.title} (#${Number(opts.pr)})`, message: commitMessage,
    });
  } catch (error) {
    return refuse({ reason: 'merge-failed', detail: String(error?.message ?? error) });
  }
  if (response?.merged !== true || typeof response.sha !== 'string' || !/^[0-9a-f]{40}$/.test(response.sha)) {
    return refuse({ reason: 'merge-failed', detail: `GitHub did not report a merge: ${JSON.stringify(response).slice(0, 300)}` });
  }
  io.out(JSON.stringify({ ...result, kit, merged: true, mergeCommit: response.sha }));
  return 0;
}

// Whether a text has a line equal to `line`; a line may end in a carriage return.
const hasLine = (text, line) => typeof text === 'string' && text.split('\n').some((l) => l.replace(/\r$/, '') === line);

// How often, and how far apart, `merge` reads the result of an enqueue request.
export const ENQUEUE_STATUS_READS = 6;
export const ENQUEUE_STATUS_PAUSE_MS = 5_000;

const messageOf = (answer) => (typeof answer?.details?.message === 'string' ? answer.details.message : null);

// The queue route of `merge`: the squash commit GitHub's queue writes is the pull request
// title and body, so the marker must be a line of the body and the settings must say so.
// Then one write, the enqueue request at the evaluated head, no retry, and a few reads
// of its result.
async function enqueue(opts, io, result, queue, refuse, kit) {
  const { expectedHeadSha, marker } = result.merge;
  if (!hasLine(queue.body, marker)) return refuse({ reason: 'marker-missing', detail: `the pull request body has no line ${JSON.stringify(marker)}` });
  const methods = queue.mergeMethods ?? [];
  if (methods.length === 0 || methods.some((m) => m !== 'SQUASH') || queue.squashTitle !== 'PR_TITLE' || queue.squashMessage !== 'PR_BODY') {
    return refuse({
      reason: 'squash-settings',
      detail: `the merge queue must squash with title PR_TITLE and message PR_BODY; it has method ${methods.join(',') || 'none'}, title ${queue.squashTitle}, message ${queue.squashMessage}`,
    });
  }
  const number = Number(opts.pr);
  const gh = makeGithub(io.run);
  const queued = () => {
    io.out(JSON.stringify({ ...result, kit, merged: false, queued: true }));
    return 0;
  };
  const unknown = (detail) => refuse({ reason: 'enqueue-unknown', detail: `the enqueue request was sent and its result is unknown: ${detail}` });
  let sent;
  try {
    sent = await gh.enqueuePull(opts.repo, number, { sha: expectedHeadSha });
  } catch (error) {
    return unknown(String(error?.message ?? error));
  }
  const { answer } = sent;
  // GitHub refused the request: a 4xx answer or `failed`. Nothing was queued.
  if (answer?.status === 'failed' || (sent.code !== 0 && /\(HTTP 4\d\d\)/.test(sent.detail))) {
    return refuse({ reason: 'merge-failed', detail: messageOf(answer) ?? (sent.detail || JSON.stringify(answer).slice(0, 300)) });
  }
  if (sent.code !== 0) return unknown(sent.detail || JSON.stringify(answer).slice(0, 300));
  // 200: the pull request is in the queue already.
  if (answer?.status === 'enqueued') return queued();
  const uuid = answer?.details?.uuid;
  if (answer?.status !== 'pending' || typeof uuid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) {
    return unknown(`GitHub answered ${JSON.stringify(answer).slice(0, 300)}`);
  }
  let last = `request ${uuid} still pending`;
  for (let i = 0; i < ENQUEUE_STATUS_READS; i += 1) {
    await io.sleep(ENQUEUE_STATUS_PAUSE_MS);
    let status;
    try {
      status = await gh.enqueueStatus(opts.repo, number, uuid);
    } catch (error) {
      last = `request ${uuid}: ${String(error?.message ?? error)}`;
      continue;
    }
    if (status?.status === 'enqueued') return queued();
    if (status?.status === 'failed') return refuse({ reason: 'merge-failed', detail: messageOf(status) ?? JSON.stringify(status).slice(0, 300) });
    last = `request ${uuid} answered ${JSON.stringify(status).slice(0, 200)}`;
  }
  return unknown(last);
}

// A query that failed or cannot be evaluated: no partial answer.
const queueError = (io, kit, error, detail) => {
  io.out(JSON.stringify({ error, detail, kit }));
  return 1;
};

// How long `tend` waits before it reads a completed review without a result once more.
export const REVIEW_RESULT_PAUSE_MS = 60_000;

// Evaluates the open queue-lane pull requests oldest first, as `evaluate` does, and
// answers with the first one whose verdict asks for a changing action. Writes nothing.
async function runTend(opts, io, kit) {
  let listed;
  try {
    listed = await collectTend({ repo: opts.repo, repoDir: opts['repo-dir'] }, { run: io.run });
  } catch (error) {
    return queueError(io, kit, 'collect-failed', String(error?.message ?? error));
  }
  const queue = tendPulls(listed.manifestText, opts.repo, listed.pulls);
  if (!queue.ok) return queueError(io, kit, queue.error, queue.detail);
  const skipped = [];
  for (const number of queue.pulls) {
    const read = async () => {
      const { result, input } = await gate({ repo: opts.repo, prNumber: number, repoDir: opts['repo-dir'], replay: false, manifestFile: null }, io);
      return { result, step: tendStep(result, input?.pr.body) };
    };
    let { result, step } = await read();
    if (step.error === undefined && step.action === 'review') {
      await io.sleep(REVIEW_RESULT_PAUSE_MS);
      ({ result, step } = await read());
    }
    if (step.error !== undefined) return queueError(io, kit, step.error, `pull request #${number}: ${step.detail}`);
    if (step.action === 'skip') {
      skipped.push({ pr: number, verdict: result.verdict, reasons: result.reasons });
      continue;
    }
    const note = step.note === undefined ? {} : { note: step.note };
    io.out(JSON.stringify({ action: step.action, pr: number, headSha: result.headSha, verdict: result.verdict, reasons: result.reasons, ...note, skipped, kit }));
    return 0;
  }
  io.out(JSON.stringify({ action: 'none', skipped, kit }));
  return 0;
}

// Whether a run may claim, and which queue item. Writes nothing.
async function runPick(opts, io, kit) {
  let input;
  try {
    input = await collectPick({ repo: opts.repo, repoDir: opts['repo-dir'] }, { run: io.run });
  } catch (error) {
    return queueError(io, kit, 'collect-failed', String(error?.message ?? error));
  }
  const answer = pick({ ...input, repo: opts.repo, now: io.now() });
  if (answer.error !== undefined) return queueError(io, kit, answer.error, answer.detail);
  io.out(JSON.stringify({ ...answer, kit }));
  return 0;
}

// Reports the commits on a base branch after `--from` that did not come from a pull
// request merge GitHub made. Reads the GitHub API only and writes nothing.
async function runAudit(opts, io, kit) {
  let input;
  try {
    input = await collectAudit({ repo: opts.repo, base: opts.base, from: opts.from }, { run: io.run });
  } catch (error) {
    return queueError(io, kit, 'collect-failed', String(error?.message ?? error));
  }
  const { checked, findings } = auditBase(input);
  io.out(JSON.stringify({ repo: opts.repo, base: opts.base, from: opts.from, tip: input.tip, checked, findings, kit }));
  return findings.length === 0 ? 0 : 1;
}

/**
 * @param {string[]} argv
 * @param {object} [overrides] test seams: collect, run, readFile, out, err, cliDir, now, sleep
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, overrides = {}) {
  const io = {
    collect: realCollect,
    run: realRun,
    readFile: (path) => fsReadFile(path, 'utf8'),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    cliDir: dirname(fileURLToPath(import.meta.url)),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    ...overrides,
  };
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(error.message);
    for (const line of USAGE) io.err(line);
    return 2;
  }
  const kit = await kitCommit(io.run, io.cliDir);
  if (parsed.command === 'backtest') return runBacktest(parsed.opts, io, kit);
  if (parsed.command === 'merge') return runMerge(parsed.opts, io, kit);
  if (parsed.command === 'tend') return runTend(parsed.opts, io, kit);
  if (parsed.command === 'pick') return runPick(parsed.opts, io, kit);
  if (parsed.command === 'audit') return runAudit(parsed.opts, io, kit);
  return runOne(parsed.command, parsed.opts, io, kit);
}

// Run as a program, also through the `bin` symlink.
const entry = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entry !== null && entry === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
