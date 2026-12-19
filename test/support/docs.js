// Checks on the Markdown documentation. A helper, not a test file: every
// function takes text and returns what it found, and holds no assertion.

/** The words of a text, as `wc -w` counts them. */
export const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;

// The lines of a Markdown text outside fenced code blocks.
function proseLines(text) {
  const lines = [];
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) { fence = !fence; continue; }
    if (!fence) lines.push(line);
  }
  return lines;
}

/**
 * The anchors GitHub gives the headings of a Markdown text: lower case, punctuation
 * removed, spaces to hyphens, and `-1`, `-2` for a heading that repeats.
 * @param {string} text
 * @returns {Set<string>}
 */
export function headingAnchors(text) {
  const anchors = new Set();
  const used = new Map();
  for (const line of proseLines(text)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const slug = match[1].toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/ /g, '-');
    const n = used.get(slug) ?? 0;
    used.set(slug, n + 1);
    anchors.add(n === 0 ? slug : `${slug}-${n}`);
  }
  return anchors;
}

/** The targets of the Markdown links of a text that are not web addresses. */
export function relativeLinks(text) {
  const links = [];
  for (const line of proseLines(text)) {
    for (const match of line.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!/^[a-z][a-z0-9+.-]*:/i.test(match[1])) links.push(match[1]);
    }
  }
  return links;
}

/**
 * The relative links of `files` that lead nowhere.
 * @param {Record<string, string>} files   Markdown text by repository path
 * @param {(path: string) => boolean} exists whether a repository path exists
 * @returns {string[]} one line per broken link: `<file>: <target>`
 */
export function brokenLinks(files, exists) {
  const broken = [];
  for (const [file, text] of Object.entries(files)) {
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    for (const target of relativeLinks(text)) {
      const [path, fragment] = target.split('#');
      const parts = [];
      for (const part of (path === '' ? file : `${dir}/${path}`).split('/')) {
        if (part === '' || part === '.') continue;
        if (part === '..') parts.pop(); else parts.push(part);
      }
      const resolved = parts.join('/');
      const anchorsOf = Object.hasOwn(files, resolved) ? headingAnchors(files[resolved]) : null;
      const ok = exists(resolved) && (fragment === undefined || (anchorsOf !== null && anchorsOf.has(fragment)));
      if (!ok) broken.push(`${file}: ${target}`);
    }
  }
  return broken;
}

/** The files over their word limit: `<file>: <words> words, limit <limit>`. */
export function overBudget(files, limitOf) {
  return Object.entries(files)
    .map(([file, text]) => ({ file, words: wordCount(text), limit: limitOf(file) }))
    .filter((f) => f.words > f.limit)
    .map((f) => `${f.file}: ${f.words} words, limit ${f.limit}`);
}

/** The commands the first column of the table under `## Commands` names. */
export function tableCommands(text) {
  const lines = text.split('\n');
  const start = lines.indexOf('## Commands');
  if (start === -1) return [];
  const commands = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    const match = /^\| `([a-z-]+)` \|/.exec(line);
    if (match !== null) commands.push(match[1]);
  }
  return commands;
}

/** The commands the usage text of the CLI names, one per usage line. */
export function usageCommands(usageLines) {
  return usageLines.map((line) => /agent-pipeline-gate ([a-z-]+)/.exec(line)?.[1]).filter((name) => name !== undefined);
}
