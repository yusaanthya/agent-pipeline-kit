// Content rules are pure. They perform no I/O and use no clock or randomness.
// A content rule can only add a hold, and no reason it returns carries file text.
import { CONTENT_MAX_BYTES } from './constants.js';
import { matches } from './glob.js';

/**
 * Lines of a text: split at "\n", one trailing "\r" removed from each line, a
 * final line without a newline counts, an empty text has no lines.
 * @param {string} text
 * @returns {string[]}
 */
export function splitLines(text) {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

// A line pattern is a non-empty literal with an optional leading "^" and an
// optional trailing "$". Nothing else is special.
function readLinePattern(pattern) {
  if (typeof pattern !== 'string') return null;
  let literal = pattern;
  const start = literal.startsWith('^');
  if (start) literal = literal.slice(1);
  const end = literal.endsWith('$');
  if (end) literal = literal.slice(0, -1);
  // A line never contains "\n", so a pattern with one could never match.
  if (literal === '' || literal.includes('\n')) return null;
  return { literal, start, end };
}

/** @returns {string|null} an error message, or null when the line pattern is valid */
export function validateLinePattern(pattern) {
  return readLinePattern(pattern) === null
    ? 'line pattern must be a non-empty literal with an optional leading ^ and trailing $, and no newline'
    : null;
}

/** @returns {boolean} whether the line matches the pattern; the pattern must be valid */
export function matchLine(pattern, line) {
  const parsed = readLinePattern(pattern);
  if (parsed === null) throw new Error('invalid line pattern');
  const { literal, start, end } = parsed;
  if (start && end) return line === literal;
  if (start) return line.startsWith(literal);
  if (end) return line.endsWith(literal);
  return line.includes(literal);
}

// Line separators that common readers honour but splitLines does not split at:
// a carriage return that does not end a CRLF, VT, FF, NEL, LS and PS. One
// trailing "\r" of a "\n"-terminated line is the CRLF ending and is allowed.
// Such a character can hide a guarded line behind what looks like a new line.
const SEPARATORS = new Set(['\u000B', '\u000C', '\u0085', '\u2028', '\u2029']);
function hasHiddenSeparator(text) {
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (SEPARATORS.has(c) || (c === '\r' && text[i + 1] !== '\n')) return true;
  }
  return false;
}

function countMatching(pattern, text) {
  const counts = new Map();
  if (text === null) return counts;
  for (const line of splitLines(text)) {
    if (matchLine(pattern, line)) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/**
 * Whether a line text that matches the pattern occurs a different number of
 * times on the two sides. Order is not compared. A null side has no lines.
 * @param {string} pattern
 * @param {string|null} baseText
 * @param {string|null} headText
 * @returns {boolean}
 */
export function changedLines(pattern, baseText, headText) {
  const base = countMatching(pattern, baseText);
  const head = countMatching(pattern, headText);
  for (const [line, n] of base) if ((head.get(line) ?? 0) !== n) return true;
  for (const [line, n] of head) if ((base.get(line) ?? 0) !== n) return true;
  return false;
}

// An entry is a content target unless the mode condition already holds it: a
// type change, or a head mode that exists and is not 100644. A deleted entry
// has no head mode and is a target.
const isTarget = (f) => f.status !== 'T' && (f.headMode === null || f.headMode === '100644');

const hold = (f, code, word) => ({ verdict: 'hold:owner', code, detail: `${f.path}: ${word}` });
const missing = (f) => ({ verdict: 'blocked:input', code: 'content-missing', detail: f.path });

// Which sides a status says exist: [base, head]; null for an unknown status.
const EXISTS = { A: [false, true], M: [true, true], D: [true, false] };

const isObject = (v) => typeof v === 'object' && v !== null;

// One side as the core reads it: {kind: 'absent'} | {kind: 'unreadable'} |
// {kind: 'text', text}. Null when the collector's answer is malformed or
// contradicts the status (a collector fault, not a property of the change).
function readSide(side, shouldExist) {
  if (!isObject(side)) return null;
  if (side.state === 'absent') return shouldExist ? null : { kind: 'absent' };
  if (side.state !== 'present' || !shouldExist) return null;
  const { size, bytes } = side;
  if (!Number.isSafeInteger(size) || size < 0) return null;
  if (bytes === null) return size > CONTENT_MAX_BYTES ? { kind: 'unreadable' } : null;
  if (!(bytes instanceof Uint8Array) || bytes.length !== size) return null;
  if (size > CONTENT_MAX_BYTES || bytes.includes(0)) return { kind: 'unreadable' };
  let text;
  try {
    // ignoreBOM keeps a leading U+FEFF in the text, so that it can be seen.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: 'unreadable' };
  }
  return text.charCodeAt(0) === 0xFEFF ? { kind: 'unreadable' } : { kind: 'text', text };
}

function readSides(f, contents) {
  const exists = EXISTS[f.status];
  if (exists === undefined || !isObject(contents) || !Object.hasOwn(contents, f.path)) return null;
  const entry = contents[f.path];
  if (!isObject(entry)) return null;
  const base = readSide(entry.base, exists[0]);
  const head = readSide(entry.head, exists[1]);
  return base === null || head === null ? null : { base, head };
}

const textOf = (side) => (side.kind === 'text' ? side.text : null);
const anyUnreadable = (sides) => sides.base.kind === 'unreadable' || sides.head.kind === 'unreadable';

function entryReasons(rules, f, contents) {
  const reasons = [];
  if (!isTarget(f)) return reasons;
  const hits = (list) => (list ?? []).filter((rule) => matches(rule.glob, f.path));

  // Type 1 reads no contents.
  if (f.status === 'A' || f.status === 'D') {
    for (const glob of (rules.hold_on_add_delete ?? [])) {
      if (matches(glob, f.path)) reasons.push(hold(f, 'rule-add-delete', f.status === 'A' ? 'added' : 'deleted'));
    }
  }

  const lineRules = hits(rules.hold_on_line_change);
  if (lineRules.length === 0) return reasons;
  const sides = readSides(f, contents);
  if (sides === null) {
    reasons.push(missing(f));
    return reasons;
  }
  const unreadable = anyUnreadable(sides);

  // Type 2 also reads a side with a hidden separator as unreadable.
  const hidden = !unreadable && (hasHiddenSeparator(textOf(sides.base) ?? '') || hasHiddenSeparator(textOf(sides.head) ?? ''));
  for (const rule of lineRules) {
    if (unreadable || hidden) reasons.push(hold(f, 'rule-line-change', 'unreadable'));
    else if (changedLines(rule.pattern, textOf(sides.base), textOf(sides.head))) reasons.push(hold(f, 'rule-line-change', 'line-changed'));
  }
  return reasons;
}

/**
 * The hold reasons of the manifest's content rules for the changed entries, in
 * the order of `files`; a reason names a path and one word, never file text.
 * A target whose blobs the collector did not supply, or supplied against the
 * status, gives `blocked:input` (`content-missing`).
 * @param {import('./manifest.js').Manifest} manifest a validated manifest
 * @param {import('./verdict.js').FileChange[]} files
 * @param {Record<string, {base: object, head: object}>|undefined} contents
 * @returns {{verdict: string, code: string, detail: string}[]}
 */
export function evaluateContentRules(manifest, files, contents) {
  const rules = manifest.content_rules ?? {};
  return files.flatMap((f) => entryReasons(rules, f, contents));
}

/**
 * The paths whose blobs the collector must read: entries that match a glob of
 * `hold_on_line_change` and are content targets. In diff order, each path once.
 * @param {import('./manifest.js').Manifest} manifest a validated manifest
 * @param {import('./verdict.js').FileChange[]} files
 * @returns {string[]}
 */
export function contentTargets(manifest, files) {
  const rules = manifest.content_rules ?? {};
  const globs = (rules.hold_on_line_change ?? []).map((rule) => rule.glob);
  const paths = [];
  for (const f of files) {
    if (isTarget(f) && globs.some((glob) => matches(glob, f.path)) && !paths.includes(f.path)) paths.push(f.path);
  }
  return paths;
}
