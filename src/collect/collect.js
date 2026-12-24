// The input collector reads GitHub REST and git objects to build a GateInput.
// It holds no decisions and never checks out or executes pull request code.
import { firstParentPath } from '../core/audit.js';
import { CONTENT_MAX_BYTES, HALT_LABEL, QUEUE_BRANCH, QUEUE_DIR } from '../core/constants.js';
import { contentTargets } from '../core/content.js';
import { parseManifest } from '../core/manifest.js';
import { claimsWithoutPull } from '../core/pick.js';
import { isItemFile, queueLane } from '../core/queue.js';
import { isRefName, makeGit } from './git.js';
import { makeGithub } from './github.js';

const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const MANIFEST_PATH = '.agent-line/manifest.json';

function need(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * @param {{repo: string, prNumber: number, repoDir: string, replay?: boolean, manifestFile?: string|null}} options
 * @param {{run: typeof import('./proc.js').run, readFile: (path: string) => Promise<string>, pid?: number}} deps
 * @returns {Promise<import('../core/verdict.js').GateInput>} throws on any failed or unexpected API or git result
 */
export async function collect(options, deps) {
  const { repo, prNumber, repoDir, replay = false, manifestFile = null } = options;
  need(typeof repo === 'string' && REPO.test(repo) && !repo.split('/').some((part) => part === '.' || part === '..'), 'invalid repository name');
  need(Number.isSafeInteger(prNumber) && prNumber > 0, 'invalid pull request number');
  need(typeof repoDir === 'string' && repoDir !== '' && !repoDir.includes('\0'), 'invalid repository directory');

  const gh = makeGithub(deps.run);
  return withRefs(deps, repoDir, (git, refs, state) => gather({ repo, prNumber, replay, manifestFile }, { gh, git, readFile: deps.readFile, refs, state }));
}

// Runs `fn` with the private ref names and deletes the refs it fetched afterwards.
async function withRefs(deps, repoDir, fn) {
  const git = makeGit(deps.run, repoDir);
  const ns = `refs/agent-pipeline-kit/${deps.pid ?? process.pid}`;
  const refs = { trust: `${ns}/trust`, base: `${ns}/base`, head: `${ns}/head` };
  const state = { fetching: false };
  try {
    return await fn(git, refs, state);
  } finally {
    if (state.fetching) for (const ref of Object.values(refs)) await git.deleteRef(ref);
  }
}

const mapItems = (items, fn) => items.map(fn);
const haltOf = (issue) => ({ number: issue.number, createdAt: issue.created_at, closedAt: issue.closed_at ?? null });
const pullOf = (pull, closedAt) => ({
  number: pull.number,
  headRef: pull.head.ref,
  headRepo: pull.head.repo?.full_name ?? '',
  baseRef: pull.base.ref,
  createdAt: pull.created_at,
  closedAt,
});

// One side of a content target: its size, and its bytes unless the size is over
// the cap (then the blob is not read). Throws when git disagrees with itself.
async function readContent(git, sha) {
  need(SHA.test(sha), 'git returned an invalid blob SHA');
  const size = await git.blobSize(sha);
  if (size > CONTENT_MAX_BYTES) return { state: 'present', size, bytes: null };
  const bytes = await git.blob(sha);
  need(bytes.length === size, 'a blob differs from its size');
  return { state: 'present', size, bytes };
}

// The files changed between the merge base and the head, and the contents for
// the content rules.
async function readChanges(git, mergeBase, headSha, manifestText) {
  const raw = await git.diffRaw(mergeBase, headSha);
  const numstat = new Map((await git.diffNumstat(mergeBase, headSha)).map((entry) => [entry.key, entry]));
  const files = [];
  for (const entry of raw) {
    const counts = numstat.get(entry.key);
    need(counts !== undefined, `numstat has no entry for ${entry.path}`);
    let headHasNul = null;
    if (entry.headMode === '100644') {
      need(SHA.test(entry.dstSha), 'git returned an invalid blob SHA');
      headHasNul = (await git.blob(entry.dstSha)).includes(0);
    }
    files.push({
      path: entry.path,
      pathBytesOk: entry.pathBytesOk,
      status: entry.status,
      baseMode: entry.baseMode,
      headMode: entry.headMode,
      headHasNul,
      added: counts.added,
      deleted: counts.deleted,
    });
  }

  // Contents for the content rules: the merge-base and head blobs of the
  // paths that contentTargets names, by the object ids of the diff itself. A
  // path is defined as an own property, so that a file named `__proto__` is
  // an ordinary key.
  const contents = {};
  const parsedManifest = parseManifest(manifestText);
  if (parsedManifest.ok) {
    const targets = new Set(contentTargets(parsedManifest.manifest, files));
    for (let i = 0; i < files.length; i += 1) {
      if (!targets.has(files[i].path)) continue;
      const { status } = files[i];
      const value = {
        base: status === 'A' ? { state: 'absent' } : await readContent(git, raw[i].srcSha),
        head: status === 'D' ? { state: 'absent' } : await readContent(git, raw[i].dstSha),
      };
      Object.defineProperty(contents, files[i].path, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return { files, contents };
}

async function gather({ repo, prNumber, replay, manifestFile }, { gh, git, readFile, refs, state }) {
  const limits = [];

  // 1. Repository and pull request.
  const repoInfo = await gh.get(`/repos/${repo}`);
  const data = await gh.get(`/repos/${repo}/pulls/${prNumber}`);
  const defaultBranch = repoInfo?.default_branch;
  const headSha = data?.head?.sha;
  const headRef = data?.head?.ref;
  const baseRef = data?.base?.ref;

  // 2. Validate every value that reaches a git argument.
  need(isRefName(defaultBranch), `invalid ref name for the default branch: ${JSON.stringify(defaultBranch)}`);
  need(isRefName(baseRef), `invalid ref name for the base branch: ${JSON.stringify(baseRef)}`);
  need(typeof headSha === 'string' && SHA.test(headSha), 'the API returned an invalid head SHA');
  need(data.number === prNumber, 'the API returned another pull request');
  need(typeof headRef === 'string', 'the API returned no head branch');
  if (replay) {
    need(data.merged === true, 'the pull request is not merged');
    need(typeof data.merged_at === 'string' && ISO_UTC.test(data.merged_at), 'the API returned an invalid merge time');
    need(typeof data.merge_commit_sha === 'string' && SHA.test(data.merge_commit_sha), 'the API returned an invalid merge commit SHA');
  }
  const asOf = replay ? data.merged_at : null;
  const mergeCommit = replay ? data.merge_commit_sha : null;

  // 3. Fetch into a private namespace; the fetched head must be the API's head.
  state.fetching = true;
  await git.fetch([
    `+refs/heads/${defaultBranch}:${refs.trust}`,
    `+refs/heads/${baseRef}:${refs.base}`,
    `+refs/pull/${prNumber}/head:${refs.head}`,
  ]);
  const fetchedHead = await git.resolve(refs.head);
  need(fetchedHead === headSha, 'the fetched head differs from the API head (the head moved)');
  let baseSha = await git.resolve(refs.base);
  let mergeMessage = null;
  if (replay) {
    need(await git.isAncestor(mergeCommit, refs.base), 'the merge commit is not reachable from the base branch');
    baseSha = await git.resolve(`${mergeCommit}^1`);
    mergeMessage = await git.message(mergeCommit);
  }

  // 4. Manifest: the fetched default branch, never the working tree or the pull request.
  let manifestText;
  if (manifestFile !== null) {
    manifestText = await readFile(manifestFile);
  } else if (replay) {
    const at = await git.lastBefore(refs.trust, asOf);
    manifestText = at === null ? null : await git.textAt(at, MANIFEST_PATH);
    limits.push('manifest-by-commit-date');
  } else {
    manifestText = await git.textAt(refs.trust, MANIFEST_PATH);
  }

  // 5. Ancestry.
  const mergeBase = await git.mergeBase(baseSha, headSha);
  const baseIsAncestor = await git.isAncestor(baseSha, headSha);

  // 6. Changed files and the contents for the content rules.
  const { files, contents } = await readChanges(git, mergeBase, headSha, manifestText);

  // 7. Queue item at the base tip. The first-parent log is read only when a lane sets a fix-round cap.
  const input = {};
  const parsedManifest = parseManifest(manifestText);
  if (parsedManifest.ok && Object.values(parsedManifest.manifest.lanes).some((lane) => typeof lane.max_fix_rounds === 'number')) {
    input.firstParentLog = await git.firstParentLog(mergeBase, headSha);
  }
  const queue = QUEUE_BRANCH.exec(headRef);
  if (queue) input.queueItemText = await git.textAt(baseSha, `${QUEUE_DIR}/${queue[1]}.md`);

  // 8. REST lists, every page.
  const checkRuns = await gh.paginate(`/repos/${repo}/commits/${headSha}/check-runs?filter=all`, 'check_runs');
  const comments = await gh.paginate(`/repos/${repo}/issues/${prNumber}/comments`);
  const reviewComments = await gh.paginate(`/repos/${repo}/pulls/${prNumber}/comments`);
  const reviews = await gh.paginate(`/repos/${repo}/pulls/${prNumber}/reviews`);
  const halt = await gh.paginate(`/repos/${repo}/issues?labels=${HALT_LABEL}&state=${replay ? 'all' : 'open'}`);
  const haltIssues = mapItems(halt, haltOf);

  let title = data.title;
  let pulls;
  if (!replay) {
    pulls = mapItems(await gh.paginate(`/repos/${repo}/pulls?state=open`), (p) => pullOf(p, null));
  } else {
    limits.push('halt-label-timing');
    // Title: the `from` of the earliest rename after asOf.
    const timeline = await gh.paginate(`/repos/${repo}/issues/${prNumber}/timeline`);
    const renames = timeline
      .filter((e) => e.event === 'renamed' && Date.parse(e.created_at) > Date.parse(asOf))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    if (renames.length > 0) {
      need(typeof renames[0].rename?.from === 'string', 'a rename event has no previous title');
      title = renames[0].rename.from;
    }
    // Freeze candidates, any state, for each lane that declares a freeze.
    pulls = [];
    const manifest = parseManifest(manifestText);
    const freezes = manifest.ok
      ? Object.values(manifest.manifest.lanes).map((lane) => lane.freeze_while_open).filter((freeze) => !!freeze)
      : [];
    if (freezes.length > 0) limits.push('freeze-retarget-unknown');
    const seen = new Set();
    for (const { head, base } of freezes) {
      // The head filter needs an owner, and the live rule ignores the head repository,
      // so filter on the base and match the head branch here.
      for (const p of await gh.paginate(`/repos/${repo}/pulls?state=all&base=${encodeURIComponent(base)}`)) {
        if (p.head?.ref !== head || p.base?.ref !== base || seen.has(p.number)) continue;
        seen.add(p.number);
        pulls.push(pullOf(p, p.closed_at ?? null));
      }
    }
    // Only the latest close time is known, so an item closed and reopened before the
    // merge can look open at the merge time (a false wait, never a false merge).
    if (haltIssues.length > 0 || pulls.length > 0) limits.push('reopen-history-unknown');
  }

  // 9. Merge queue: live, and only when the head's lane merges through the queue.
  const lane = queue && parsedManifest.ok ? Object.values(parsedManifest.manifest.lanes).find((l) => l.kind === 'queue') : undefined;
  if (!replay && lane?.merge === 'queue') {
    const timeline = await gh.paginate(`/repos/${repo}/issues/${prNumber}/timeline`);
    const rules = await gh.paginate(`/repos/${repo}/rules/branches/${baseRef}`);
    input.mergeQueue = queueFacts(timeline, rules, repoInfo, data);
  }

  return {
    schema: 1,
    repo,
    manifestText,
    asOf,
    pr: {
      number: prNumber,
      state: data.state,
      merged: data.merged === true,
      draft: replay ? false : data.draft === true,
      title,
      body: stringOrNull(data.body, 'pull request body'),
      headRepo: data.head.repo?.full_name ?? '',
      headRef,
      headSha,
      baseRef,
      mergeable: replay ? null : (typeof data.mergeable === 'boolean' ? data.mergeable : null),
    },
    files,
    contents,
    baseSha,
    baseIsAncestor,
    ...input,
    checkRuns,
    codex: { comments, reviewComments, reviews },
    haltIssues,
    pulls,
    mergeMessage,
    mergeCommit,
    limits,
  };
}

const stringOrNull = (value, what) => {
  need(value === null || value === undefined || typeof value === 'string', `the API returned an invalid ${what}`);
  return value ?? null;
};

const QUEUE_EVENTS = new Set(['added_to_merge_queue', 'removed_from_merge_queue']);

// The actor of a timeline event, with the fields that identify the merge queue's own account.
const actorOf = (actor) => (typeof actor === 'object' && actor !== null
  ? { id: Number.isSafeInteger(actor.id) ? actor.id : null, login: typeof actor.login === 'string' ? actor.login : null, type: typeof actor.type === 'string' ? actor.type : null }
  : null);

// The merge-queue facts from the REST timeline (in time order: the last queue event is the
// latest), the base branch's rules, the repository and the pull request. A time or actor
// that cannot be read is passed on as null, and the core holds on it.
function queueFacts(timeline, rules, repoInfo, pull) {
  const events = timeline.filter((e) => QUEUE_EVENTS.has(e?.event));
  const latest = events.length === 0 ? null : events[events.length - 1];
  const at = typeof latest?.created_at === 'string' ? latest.created_at : null;
  const mergeMethods = rules.filter((rule) => rule?.type === 'merge_queue').map((rule) => {
    const method = rule.parameters?.merge_method;
    need(typeof method === 'string', 'the API returned a merge_queue rule without a merge method');
    return method;
  });
  return {
    inQueue: latest?.event === 'added_to_merge_queue',
    addedAt: latest?.event === 'added_to_merge_queue' ? at : null,
    removal: latest?.event === 'removed_from_merge_queue' ? { createdAt: at, actor: actorOf(latest.actor) } : null,
    body: stringOrNull(pull.body, 'pull request body'),
    squashTitle: stringOrNull(repoInfo.squash_merge_commit_title, 'squash title setting'),
    squashMessage: stringOrNull(repoInfo.squash_merge_commit_message, 'squash message setting'),
    mergeMethods,
  };
}

// A pull request of a list, with the fields `tend` and `pick` read.
function listedPull(p) {
  need(Number.isSafeInteger(p?.number) && p.number > 0, 'the API returned an invalid pull request number');
  need(typeof p.head?.ref === 'string' && typeof p.base?.ref === 'string', 'the API returned a pull request without branches');
  need(typeof p.created_at === 'string' && !Number.isNaN(Date.parse(p.created_at)), 'the API returned an invalid creation time');
  return {
    number: p.number,
    state: p.state,
    headRef: p.head.ref,
    headRepo: p.head.repo?.full_name ?? '',
    baseRef: p.base.ref,
    title: typeof p.title === 'string' ? p.title : '',
    createdAt: p.created_at,
    mergedAt: p.merged_at ?? null,
    mergeCommit: p.merge_commit_sha ?? null,
  };
}

function checkOptions({ repo, repoDir }) {
  need(typeof repo === 'string' && REPO.test(repo) && !repo.split('/').some((part) => part === '.' || part === '..'), 'invalid repository name');
  need(typeof repoDir === 'string' && repoDir !== '' && !repoDir.includes('\0'), 'invalid repository directory');
}

// Fetches the default branch into the trust ref and reads the manifest from it.
async function trustedManifest(repo, gh, git, refs, state) {
  const defaultBranch = (await gh.get(`/repos/${repo}`))?.default_branch;
  need(isRefName(defaultBranch), `invalid ref name for the default branch: ${JSON.stringify(defaultBranch)}`);
  state.fetching = true;
  await git.fetch([`+refs/heads/${defaultBranch}:${refs.trust}`]);
  return git.textAt(refs.trust, MANIFEST_PATH);
}

/**
 * The input of `tendPulls`: the manifest of the default branch and the open pull requests.
 * @param {{repo: string, repoDir: string}} options
 * @param {{run: typeof import('./proc.js').run, pid?: number}} deps
 * @returns {Promise<{manifestText: string|null, pulls: object[]}>} throws on any failed or unexpected API or git result
 */
export async function collectTend(options, deps) {
  checkOptions(options);
  const { repo, repoDir } = options;
  const gh = makeGithub(deps.run);
  return withRefs(deps, repoDir, async (git, refs, state) => {
    const manifestText = await trustedManifest(repo, gh, git, refs, state);
    const pulls = mapItems(await gh.paginate(`/repos/${repo}/pulls?state=open`), listedPull);
    return { manifestText, pulls };
  });
}

/**
 * The input of `pick`, except the repository and the time. Without a queue lane
 * in the manifest only `manifestText` is read, and `pick` reports why.
 * @param {{repo: string, repoDir: string}} options
 * @param {{run: typeof import('./proc.js').run, pid?: number}} deps
 * @returns {Promise<Omit<import('../core/pick.js').PickInput, 'repo'|'now'>>} throws on any failed or unexpected API or git result
 */
export async function collectPick(options, deps) {
  checkOptions(options);
  const { repo, repoDir } = options;
  const gh = makeGithub(deps.run);
  return withRefs(deps, repoDir, async (git, refs, state) => {
    const manifestText = await trustedManifest(repo, gh, git, refs, state);
    const queue = queueLane(manifestText);
    if (!queue.ok) return { manifestText };
    const base = queue.lane.base;
    need(isRefName(base), `invalid ref name for the lane base: ${JSON.stringify(base)}`);
    // A shallow clone is deepened, so that the base history holds every merge commit.
    await git.fetch([`+refs/heads/${base}:${refs.base}`], { unshallow: await git.isShallow() });
    const baseSha = await git.resolve(refs.base);

    // The queue folder at the base tip; only item files are read.
    const tree = await git.listTree(baseSha, QUEUE_DIR);
    const texts = await git.blobTexts(tree.filter(isItemFile).map((entry) => entry.sha));
    const entries = tree.map((entry) => ({
      name: entry.name, type: entry.type, text: isItemFile(entry) ? texts.get(entry.sha) : null,
    }));

    const pulls = mapItems(await gh.paginate(`/repos/${repo}/pulls?state=all`), listedPull);
    const branches = mapItems(await gh.paginate(`/repos/${repo}/branches`), (b) => {
      need(typeof b?.name === 'string' && SHA.test(b.commit?.sha ?? ''), 'the API returned an invalid branch');
      return { name: b.name, sha: b.commit.sha };
    });
    // The committer date of a claim branch's tip is read only where no pull request exists.
    const claimDates = {};
    for (const branch of claimsWithoutPull(repo, branches, pulls)) {
      const date = (await gh.get(`/repos/${repo}/commits/${branch.sha}`))?.commit?.committer?.date;
      need(typeof date === 'string' && !Number.isNaN(Date.parse(date)), `the API returned no committer date for ${branch.name}`);
      claimDates[branch.name] = date;
    }
    const baseLog = await git.logGraph(refs.base);
    return { manifestText, base: { ref: base, sha: baseSha }, entries, branches, pulls, claimDates, baseLog };
  });
}

// How many pages of the commit list the audit reads at most: 100 commits a page.
const AUDIT_MAX_PAGES = 100;

/**
 * Gathers the input of the base audit from the GitHub API alone: no clone, no fetch,
 * no write. The tip is read once, and the commit list and the pull requests are read
 * after it, so that every merge up to that tip is in the list of pull requests.
 * @param {{repo: string, base: string, from: string}} options
 * @param {{run: typeof import('./proc.js').run}} deps
 * @returns {Promise<import('../core/audit.js').AuditInput>} throws on any failed or unexpected API result
 */
export async function collectAudit(options, deps) {
  const { repo, base, from } = options;
  need(typeof repo === 'string' && REPO.test(repo) && !repo.split('/').some((part) => part === '.' || part === '..'), 'invalid repository name');
  need(isRefName(base), `invalid ref name for the base branch: ${JSON.stringify(base)}`);
  need(typeof from === 'string' && SHA.test(from), 'invalid start commit');
  const gh = makeGithub(deps.run);
  const tip = (await gh.get(`/repos/${repo}/git/ref/heads/${base}`))?.object?.sha;
  need(typeof tip === 'string' && SHA.test(tip), 'the API returned an invalid tip for the base branch');

  // The commits reachable from the tip, newest first, page by page, until the walk
  // along first parents has every commit down to `from` or down to a root commit.
  const bySha = new Map();
  for (let page = 1; ; page += 1) {
    const walk = firstParentPath(tip, from, bySha);
    if (walk.end !== 'unknown') break;
    need(page <= AUDIT_MAX_PAGES, `the start commit is not within ${AUDIT_MAX_PAGES * 100} commits of the tip`);
    const list = await gh.get(`/repos/${repo}/commits?sha=${tip}&per_page=100&page=${page}`);
    need(Array.isArray(list), 'the API returned no commit list');
    need(list.length > 0, `the commit list ended before commit ${walk.at}`);
    for (const c of list) {
      need(typeof c?.sha === 'string' && SHA.test(c.sha), 'the API returned an invalid commit');
      need(Array.isArray(c.parents) && c.parents.every((p) => typeof p?.sha === 'string' && SHA.test(p.sha)), 'the API returned invalid parents');
      const verified = c.commit?.verification?.verified;
      need(verified === true || verified === false, 'the API returned no signature verdict');
      const login = c.committer?.login;
      bySha.set(c.sha, { sha: c.sha, parents: c.parents.map((p) => p.sha), committerLogin: typeof login === 'string' ? login : null, verified });
    }
  }

  const closed = await gh.paginate(`/repos/${repo}/pulls?state=closed&base=${encodeURIComponent(base)}`);
  const pulls = [];
  for (const pull of closed) {
    need(Number.isSafeInteger(pull?.number) && SHA.test(pull.head?.sha ?? ''), 'the API returned an invalid pull request');
    if (typeof pull.merged_at !== 'string') continue;
    need(pull.base?.ref === base, 'the API returned a pull request into another base');
    need(pull.merge_commit_sha === null || SHA.test(pull.merge_commit_sha ?? ''), 'the API returned an invalid merge commit SHA');
    pulls.push({ number: pull.number, mergeCommitSha: pull.merge_commit_sha, headSha: pull.head.sha });
  }
  return { from, tip, commits: [...bySha.values()], pulls };
}
