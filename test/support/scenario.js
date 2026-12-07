// Helpers for behaviour scenarios that enter through `main(argv, overrides)`.
// A helper, not a test. The fake world's pull request is clean for the runner
// lane except for the open promotion pull request and the missing Codex
// review, which these overrides settle.

import assert from 'node:assert/strict';
import { main } from '../../src/cli.js';
import { codexSummary } from './baseline.js';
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

const checkPathsArgv = ['check-paths', '--repo', REPO, '--repo-dir', '/work/clone', '--base', 'main', '--head', SHAS.HEAD];

/**
 * Runs `check-paths` against the fake world, where the head commit exists in the
 * clone. Unlike `gate`, a usage error prints no result.
 * @param {object} [over] makeWorld overrides
 * @param {string[]} [extra] options added after --repo, --repo-dir, --base and --head
 */
export async function checkPaths(over = {}, extra = []) {
  const world = makeWorld({ ...over, pid: process.pid, refs: { [SHAS.HEAD]: SHAS.HEAD, ...over.refs } });
  const out = [];
  const err = [];
  const argv = [...checkPathsArgv, ...extra];
  const code = await main(argv, { run: world.run, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, result: out.length === 1 ? JSON.parse(out[0]) : null, out, err, world };
}

const mergeTool = 'mcp__github__merge_pull_request';
export const mergeCall = (input = {}) => ({
  tool_name: mergeTool,
  tool_input: {
    owner: 'owner', repo: 'repo', pullNumber: 7, merge_method: 'squash', expectedHeadSha: SHAS.HEAD,
    commit_message: 'Merge it.\n\nAuto-Merged-By: test-runner', ...input,
  },
});

/**
 * Runs the `hook` command against the fake world with a tool call on stdin.
 * @param {object} call the PreToolUse input, or a raw string for malformed input
 * @param {object} [over] makeWorld overrides
 */
export async function hook(call, over = {}) {
  const world = makeWorld({ ...over, pid: process.pid, rest: { ...noPromotion, ...codexCleanOn(), ...over.rest } });
  const err = [];
  const stdin = async () => (typeof call === 'string' ? call : JSON.stringify(call));
  const code = await main(['hook', '--repo-dir', '/work/clone'], { run: world.run, stdin, out: () => {}, err: (line) => err.push(line) });
  return { code, err };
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
