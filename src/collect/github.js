// GitHub REST through `gh api`: reads, and the one write the `merge` command makes. No decisions here.
// GraphQL only for the merge queue, with fixed documents and the values as variables.

const MAX_PAGES = 100;
const PER_PAGE = 100;
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// The merge-queue state of one pull request and the repository settings the queue route needs.
export const QUEUE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $base: String!) {
  repository(owner: $owner, name: $name) {
    squashMergeCommitTitle
    squashMergeCommitMessage
    mergeQueue(branch: $base) { configuration { mergeMethod } }
    pullRequest(number: $number) {
      id
      number
      headRefOid
      body
      isInMergeQueue
      mergeQueueEntry { state }
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { ... on RemovedFromMergeQueueEvent { createdAt reason } }
      }
    }
  }
}`;

export const ENQUEUE_MUTATION = `mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enqueuePullRequest(input: {pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid}) {
    mergeQueueEntry { state }
  }
}`;

function checkTarget(repo, number, what) {
  if (typeof repo !== 'string' || !REPO.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error(`refusing to ${what} in an unexpected repository: ${JSON.stringify(repo)}`);
  }
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`refusing to ${what} an unexpected pull request number: ${JSON.stringify(number)}`);
}

/** @param {typeof import('./proc.js').run} run */
export function makeGithub(run) {
  async function get(path) {
    if (!/^\/repos\/[\x21-\x7e]+$/.test(path)) throw new Error(`refusing an unexpected API path: ${path}`);
    const result = await run('gh', ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', path], {
      timeoutMs: 60_000,
    });
    if (result.code !== 0) {
      const detail = result.stderr.toString('utf8').trim().slice(0, 300);
      throw new Error(`gh api ${path} failed (exit ${result.code}): ${detail}`);
    }
    try {
      return JSON.parse(result.stdout.toString('utf8'));
    } catch (error) {
      throw new Error(`gh api ${path} returned invalid JSON: ${error.message}`);
    }
  }

  // Reads every page: until a page has fewer than 100 items. More than 100
  // pages throws. `key` names the array inside an object response.
  async function paginate(path, key = null) {
    const items = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const body = await get(`${path}${sep}per_page=${PER_PAGE}&page=${page}`);
      const list = key === null ? body : body?.[key];
      if (!Array.isArray(list)) throw new Error(`gh api ${path}: expected an array${key ? ` under "${key}"` : ''}`);
      items.push(...list);
      if (list.length < PER_PAGE) return items;
    }
    throw new Error(`gh api ${path}: more than ${MAX_PAGES} pages`);
  }

  // The only write: squash-merge one pull request at the head SHA the caller names.
  // The path is built here from a validated repository and number, and the body
  // goes as JSON on standard input, so that no value is read as a `gh api` field or file.
  async function mergePull(repo, number, { method, sha, title, message }) {
    if (typeof repo !== 'string' || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) {
      throw new Error(`refusing to merge in an unexpected repository: ${JSON.stringify(repo)}`);
    }
    if (!Number.isSafeInteger(number) || number < 1) throw new Error(`refusing to merge an unexpected pull request number: ${JSON.stringify(number)}`);
    const path = `/repos/${repo}/pulls/${number}/merge`;
    const input = JSON.stringify({ merge_method: method, sha, commit_title: title, commit_message: message });
    const result = await run('gh', ['api', '--method', 'PUT', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json', path, '--input', '-'], {
      timeoutMs: 60_000,
      input,
    });
    if (result.code !== 0) {
      const detail = result.stderr.toString('utf8').trim().slice(0, 300);
      throw new Error(`gh api PUT ${path} failed (exit ${result.code}): ${detail}`);
    }
    try {
      return JSON.parse(result.stdout.toString('utf8'));
    } catch (error) {
      throw new Error(`gh api PUT ${path} returned invalid JSON: ${error.message}`);
    }
  }

  // One GraphQL document, the body as JSON on standard input. gh exits non-zero when
  // the answer carries errors, and its standard error then holds GitHub's message.
  async function graphql(document, variables, label) {
    const result = await run('gh', ['api', '--method', 'POST', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json', 'graphql', '--input', '-'], {
      timeoutMs: 60_000,
      input: JSON.stringify({ query: document, variables }),
    });
    if (result.code !== 0) {
      const detail = result.stderr.toString('utf8').trim().slice(0, 300);
      throw new Error(`gh api graphql ${label} failed (exit ${result.code}): ${detail}`);
    }
    try {
      return JSON.parse(result.stdout.toString('utf8'));
    } catch (error) {
      throw new Error(`gh api graphql ${label} returned invalid JSON: ${error.message}`);
    }
  }

  // A read: the merge-queue state of one pull request into `base`.
  async function queueState(repo, number, base) {
    checkTarget(repo, number, 'read');
    if (typeof base !== 'string' || base === '') throw new Error(`refusing to read the merge queue of an unexpected branch: ${JSON.stringify(base)}`);
    const [owner, name] = repo.split('/');
    return graphql(QUEUE_STATE_QUERY, { owner, name, number, base }, 'queue state');
  }

  // The queue route's only write: add one pull request to the merge queue at the head SHA
  // the caller names. `pullId` is that pull request's node id. A REST
  // `PUT /repos/{repo}/pulls/{number}/merge-async` could replace this with the same contract.
  async function enqueuePull(repo, number, { pullId, sha }) {
    checkTarget(repo, number, 'enqueue');
    if (typeof pullId !== 'string' || !/^[A-Za-z0-9_=-]+$/.test(pullId)) throw new Error(`refusing to enqueue an unexpected node id: ${JSON.stringify(pullId)}`);
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`refusing to enqueue an unexpected head SHA: ${JSON.stringify(sha)}`);
    return graphql(ENQUEUE_MUTATION, { pullRequestId: pullId, expectedHeadOid: sha }, 'enqueue');
  }

  return { get, paginate, mergePull, queueState, enqueuePull };
}
