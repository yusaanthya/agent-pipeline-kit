// GitHub REST through `gh api`: reads, and the one write the `merge` command makes. No decisions here.

const MAX_PAGES = 100;
const PER_PAGE = 100;
const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
    checkTarget(repo, number, 'merge');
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

  // The queue route's only write: ask GitHub to add one pull request to the merge queue
  // at the head SHA the caller names. The path is built from the validated repository and
  // number, the body goes as JSON on standard input. GitHub answers 202 `pending` with a
  // `uuid` to read the result by, or 200 `enqueued` when the pull request is already queued.
  // Resolves on any answer: `code` is gh's exit code, `answer` the parsed body or null,
  // `detail` gh's standard error. Rejects only when gh gives no answer at all.
  async function enqueuePull(repo, number, { sha }) {
    checkTarget(repo, number, 'enqueue');
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`refusing to enqueue an unexpected head SHA: ${JSON.stringify(sha)}`);
    const path = `/repos/${repo}/pulls/${number}/merge-async`;
    const result = await run('gh', ['api', '--method', 'PUT', '-H', 'Accept: application/vnd.github+json', '-H', 'Content-Type: application/json', path, '--input', '-'], {
      timeoutMs: 60_000,
      input: JSON.stringify({ merge_action: 'merge_queue', sha }),
    });
    let answer = null;
    try {
      answer = JSON.parse(result.stdout.toString('utf8'));
    } catch {
      answer = null;
    }
    return { code: result.code, answer, detail: result.stderr.toString('utf8').trim().slice(0, 300) };
  }

  // A read: the result of an enqueue request, by the `uuid` GitHub gave it.
  async function enqueueStatus(repo, number, uuid) {
    checkTarget(repo, number, 'read');
    if (typeof uuid !== 'string' || !UUID.test(uuid)) throw new Error(`refusing to read an unexpected enqueue request id: ${JSON.stringify(uuid)}`);
    return get(`/repos/${repo}/pulls/${number}/merge-async/${uuid}`);
  }

  return { get, paginate, mergePull, enqueuePull, enqueueStatus };
}
