// Helpers for behaviour scenarios that enter through `main(argv, overrides)`.
// A helper, not a test. The fake world's pull request is clean for the runner
// lane except for the open promotion pull request and the missing Codex
// review, which these overrides settle.

import assert from 'node:assert/strict';
import { main } from '../../src/cli.js';
import { checkRun, codexSummary } from './baseline.js';
import { makeWorld, SHAS } from './fake-world.js';

export const REPO = 'owner/repo';

export const evaluateArgv = ['evaluate', '--repo', REPO, '--pr', '7', '--repo-dir', '/work/clone'];

// REST overrides: no open promotion pull request, and a clean Codex review of the head.
export const noPromotion = { [`/repos/${REPO}/pulls?state=open`]: [] };
export const codexCleanOn = (sha = SHAS.HEAD) => ({ [`/repos/${REPO}/issues/7/comments`]: [codexSummary({ commit_sha: sha })] });

// The fake world names its private refs after the process id the collector uses.
export const trustManifestKey = `refs/agent-pipeline-kit/${process.pid}/trust:.agent-line/manifest.json`;

/**
 * Runs `main` against the fake world and returns what a caller of the program
 * sees: the exit code, the printed result and the error lines.
 * @param {object} [over] makeWorld overrides; `rest` is merged over the clean defaults
 * @param {string[]} [argv]
 */
export async function gate(over = {}, argv = evaluateArgv) {
  const world = makeWorld({ ...over, pid: process.pid, rest: { ...noPromotion, ...codexCleanOn(), ...over.rest } });
  const out = [];
  const err = [];
  const code = await main(argv, { run: world.run, out: (line) => out.push(line), err: (line) => err.push(line) });
  assert.equal(out.length, 1, 'one printed result');
  return { code, result: JSON.parse(out[0]), err, world };
}

export const mergeArgv = ['merge', '--repo', REPO, '--pr', '7', '--repo-dir', '/work/clone'];
const PINNED = 'a'.repeat(40); // the `kit` of the fake world's manifest

/**
 * Runs the `merge` command against the fake world, whose kit checkout is the
 * commit its manifest pins unless `over.refs` says otherwise (`HEAD: undefined`
 * makes the checkout unreadable). `puts` are the recorded merge writes.
 * @param {object} [over] makeWorld overrides; `merge` is the canned answer of the write
 * @param {string[]} [argv]
 */
export async function merge(over = {}, argv = mergeArgv) {
  const world = makeWorld({ ...over, pid: process.pid, refs: { HEAD: PINNED, ...over.refs }, rest: { ...noPromotion, ...codexCleanOn(), ...over.rest } });
  const out = [];
  const err = [];
  const code = await main(argv, { run: world.run, out: (line) => out.push(line), err: (line) => err.push(line) });
  const puts = world.calls.filter((c) => c.cmd === 'gh' && c.args.includes('PUT'));
  return { code, result: out.length === 1 ? JSON.parse(out[0]) : null, out, err, world, puts };
}

// `tend` and `pick` read lists of pull requests. Each listed queue pull request
// has its own head, check runs, comments and queue item at the base tip.
const ZERO = '0'.repeat(40);
const ONLY_SRC = `:100644 100644 ${SHAS.S_OLD} ${SHAS.S_NEW} M\0src/x.go\0`;
export const headOf = (number) => number.toString(16).padStart(40, '6');

/** A pull request of a REST list: open, from a queue branch of this repository into main, unless `extra` says otherwise. */
export const listedPull = (number, id, extra = {}) => ({
  number, state: 'open', draft: false, title: `feat: ${id}`, mergeable: true,
  head: { sha: headOf(number), ref: `claude/item-${id}`, repo: { full_name: REPO } }, base: { ref: 'main' },
  created_at: '2026-11-10T10:00:00Z', merged_at: null, merge_commit_sha: null, ...extra,
});

/**
 * Runs `tend` against the fake world. `pulls` are the open queue pull requests
 * (listedPull objects plus optional `checks`, `comments`, `reviewComments` and
 * `item`, the queue item text); `over.open` adds other open pull requests.
 * @param {object[]} pulls
 * @param {object} [over] makeWorld overrides; `rest` is merged last
 * @param {string[]} [argv]
 */
export async function tend(pulls, over = {}, argv = ['tend', '--repo', REPO, '--repo-dir', '/work/clone']) {
  const { open = [], rest: restOver = {}, blobs: blobsOver = {}, ...worldOver } = over;
  const strip = ({ checks, comments, reviewComments, item, ...p }) => p;
  const rest = { [`/repos/${REPO}/pulls?state=open`]: [...pulls.map(strip), ...open] };
  const blobs = {};
  for (const p of pulls) {
    const n = p.number;
    rest[`/repos/${REPO}/pulls/${n}`] = strip(p);
    rest[`/repos/${REPO}/issues/${n}/comments`] = p.comments ?? [codexSummary({ commit_sha: p.head.sha })];
    rest[`/repos/${REPO}/pulls/${n}/comments`] = p.reviewComments ?? [];
    rest[`/repos/${REPO}/pulls/${n}/reviews`] = [];
    rest[`/repos/${REPO}/commits/${p.head.sha}/check-runs?filter=all`] = { check_runs: p.checks ?? [checkRun()] };
    const id = /^claude\/item-(.+)$/.exec(p.head.ref)?.[1];
    if (id) blobs[`${SHAS.BASE}:.agent-line/queue/${id}.md`] = p.item ?? '---\nmerge: runner\n---\n';
  }
  // The head ref resolves to the head of the pull request fetched last.
  let fetched = null;
  const ns = `refs/agent-pipeline-kit/${process.pid}`;
  const runHook = async (cmd, args) => {
    if (cmd !== 'git') return null;
    const pullRef = args.find((a) => a.startsWith('+refs/pull/'));
    if (args[2] === 'fetch' && pullRef) fetched = Number(/^\+refs\/pull\/(\d+)\//.exec(pullRef)[1]);
    if (args[2] === 'rev-parse' && args[args.length - 1] === `${ns}/head^{commit}` && fetched !== null) {
      return { stdout: Buffer.from(`${headOf(fetched)}\n`), stderr: Buffer.alloc(0), code: 0 };
    }
    return null;
  };
  // The kit checkout is the commit the fake world's manifest pins.
  const world = makeWorld({
    diffRaw: ONLY_SRC, numstat: '3\t1\tsrc/x.go\0', runHook, ...worldOver, pid: process.pid,
    refs: { HEAD: PINNED, ...worldOver.refs }, blobs: { ...blobs, ...blobsOver }, rest: { ...rest, ...restOver },
  });
  const out = [];
  const err = [];
  const code = await main(argv, { run: world.run, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, result: out.length === 1 ? JSON.parse(out[0]) : null, out, err, world };
}

const BODY = '## Goal\n\nx\n\n## Acceptance criteria\n\n- x\n\n## Out of scope\n\n- y\n';
/** A valid queue item. */
export const itemText = (id, { status = 'ready', created = '2026-11-16T22:10:00+08:00', dependsOn } = {}) => [
  '---', `id: ${id}`, `status: ${status}`, `created: ${created}`, ...(dependsOn === undefined ? [] : [`dependsOn: ${dependsOn}`]), '---', BODY,
].join('\n');

/**
 * Runs `pick` against the fake world at the time `now`. The queue folder holds
 * `items` (file name without `.md` to text); `branches` are the repository's
 * branches ({name, sha}), `pulls` every pull request (listedPull objects),
 * `dates` the committer date of a branch tip by its SHA, and `log` the base
 * history in `git log -z --format=%H %P%n%B` form.
 * @param {{items?: object, branches?: object[], pulls?: object[], dates?: object, log?: string, now?: number}} queue
 * @param {object} [over] makeWorld overrides; `rest` is merged last
 * @param {string[]} [argv]
 */
export async function pickQueue({ items = {}, branches = [], pulls = [], dates = {}, log, now = Date.parse('2026-12-09T12:00:00Z') } = {}, over = {}, argv = ['pick', '--repo', REPO, '--repo-dir', '/work/clone']) {
  const { rest: restOver = {}, blobs: blobsOver = {}, ...worldOver } = over;
  const blobs = {};
  let lsTree = '';
  Object.entries(items).forEach(([name, text], i) => {
    const sha = (i + 1).toString(16).padStart(40, '3');
    blobs[sha] = text;
    lsTree += `100644 blob ${sha}\t.agent-line/queue/${name}.md\0`;
  });
  const rest = {
    [`/repos/${REPO}/pulls?state=all`]: pulls,
    [`/repos/${REPO}/branches`]: [{ name: 'main', commit: { sha: SHAS.BASE } }, ...branches.map((b) => ({ name: b.name, commit: { sha: b.sha } }))],
  };
  for (const [sha, date] of Object.entries(dates)) rest[`/repos/${REPO}/commits/${sha}`] = { sha, commit: { committer: { date } } };
  const world = makeWorld({
    lsTree, baseLog: log ?? `${SHAS.BASE} ${ZERO}\nbase\n\0${ZERO}\nroot\n\0`, ...worldOver, pid: process.pid,
    refs: { HEAD: PINNED, ...worldOver.refs }, blobs: { ...blobs, ...blobsOver }, rest: { ...rest, ...restOver },
  });
  const out = [];
  const err = [];
  const code = await main(argv, { run: world.run, now: () => now, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, result: out.length === 1 ? JSON.parse(out[0]) : null, out, err, world };
}

// The merge-queue route. A lane that merges through the queue declares no freeze.
export const MARKER = 'Auto-Merged-By: test-runner';
export const queueManifest = (lane = {}) => JSON.stringify({
  schema: 1, kit: PINNED, checks: ['check'], codex_clean: 'no_blocking', hold_paths: [],
  lanes: { runner: { kind: 'queue', base: 'main', auto_merge: true, tier: { default: 'hold', auto: ['**'] }, marker: MARKER, merge: 'queue', ...lane } },
});
const reply = (stdout, code = 0, stderr = '') => ({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), code });

/**
 * The answer of the queue-state read for pull request `number` at `head`: not in the
 * queue, never removed, the marker in the body and the settings of the queue route.
 * `pull` edits the pull request, `repository` the settings.
 */
export const queueStateAnswer = ({ number = 7, head = SHAS.HEAD, pull = {}, repository = {} } = {}) => reply(JSON.stringify({
  data: {
    repository: {
      squashMergeCommitTitle: 'PR_TITLE', squashMergeCommitMessage: 'PR_BODY', mergeQueue: { configuration: { mergeMethod: 'SQUASH' } }, ...repository,
      pullRequest: {
        id: `PR_node${number}`, number, headRefOid: head, body: `Does x.\n\n${MARKER}\n`, isInMergeQueue: false, mergeQueueEntry: null,
        timelineItems: { nodes: [] }, ...pull,
      },
    },
  },
}));
export const enqueuedAnswer = () => reply(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { state: 'QUEUED' } } } }));

/** A `graphql` answerer for the fake world: the queue-state read and the enqueue, each from the request's variables. */
export const queueGraphql = ({ state = () => queueStateAnswer(), enqueue = () => enqueuedAnswer() } = {}) => (body) => (
  body.query.startsWith('mutation') ? enqueue(body.variables) : state(body.variables));
