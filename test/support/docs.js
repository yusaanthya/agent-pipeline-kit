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

/** The contents of the fenced code blocks of one language, in order. */
export function fencedBlocks(text, language) {
  const blocks = [];
  let open = null;
  for (const line of text.split('\n')) {
    if (open === null) {
      if (line.trim() === `\`\`\`${language}`) open = [];
    } else if (line.trim() === '```') {
      blocks.push(open.join('\n'));
      open = null;
    } else {
      open.push(line);
    }
  }
  return blocks;
}

/**
 * What a diagram names that the code also names: the `.agent-line/` paths, the
 * prefixes of branches under `claude/`, and the commands listed after `kit commands:`.
 * @param {string} diagram the source of one Mermaid block
 * @returns {{paths: string[], branchPrefixes: string[], commands: string[]}}
 */
export function diagramNames(diagram) {
  const paths = [...diagram.matchAll(/\.agent-line\/[A-Za-z0-9._/-]*/g)].map((m) => m[0].replace(/\/$/, ''));
  const branchPrefixes = [...diagram.matchAll(/claude\/[a-z]+-/g)].map((m) => m[0]);
  const listed = /kit commands:([a-z, -]+)/.exec(diagram);
  const commands = listed === null ? [] : listed[1].split(',').map((name) => name.trim()).filter(Boolean);
  return { paths, branchPrefixes, commands };
}

/** The names of a diagram that the code does not have, each as `<kind>: <name>`. */
export function unknownDiagramNames(names, known) {
  return [
    ...names.paths.filter((path) => !known.paths.includes(path)).map((path) => `path: ${path}`),
    ...names.branchPrefixes.filter((prefix) => !known.isQueueBranch(`${prefix}x1`)).map((prefix) => `branch prefix: ${prefix}`),
    ...names.commands.filter((name) => !known.commands.includes(name)).map((name) => `command: ${name}`),
  ];
}

/** The top-level keys of a JSON snippet whose value differs from the same key of the whole. */
export function snippetDifferences(snippet, whole) {
  return Object.keys(snippet).filter((key) => JSON.stringify(snippet[key]) !== JSON.stringify(whole[key]));
}
