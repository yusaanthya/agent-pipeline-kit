// GitHub REST through `gh api`: reads, and the one write the `merge` command makes. No decisions here.

const MAX_PAGES = 100;
const PER_PAGE = 100;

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

  return { get, paginate, mergePull };
}
