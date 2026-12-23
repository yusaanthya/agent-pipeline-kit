// Queue items: the `merge` key that `evaluate` reads, the item check that `pick`
// reads, and the queue lane.
import { parseManifest } from './manifest.js';

/**
 * @param {string} text
 * @returns {{ok: true, value: 'runner'|'owner'|null} | {ok: false}}
 */
export function readMergeField(text) {
  if (typeof text !== 'string') return { ok: false };
  const lines = text.split('\n');
  if (lines[0] !== '---') return { ok: false };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { ok: false };
  const front = lines.slice(1, end);
  if (front.some((line) => line.includes('\r'))) return { ok: false };
  const mergeLines = front.filter((line) => line.startsWith('merge:'));
  if (mergeLines.length === 0) return { ok: true, value: null };
  if (mergeLines.length > 1) return { ok: false };
  const match = /^merge:[ \t]*(\S+)[ \t]*$/.exec(mergeLines[0]);
  if (!match) return { ok: false };
  if (match[1] === 'runner' || match[1] === 'owner') return { ok: true, value: match[1] };
  return { ok: false };
}

const ITEM_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const STATUS = /^[a-z]+(-[a-z]+)*$/;
const CREATED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/;
const HEADINGS = Object.freeze(['## Goal', '## Acceptance criteria', '## Out of scope']);

/** Whether a queue folder entry is an item file: a blob whose name ends in `.md`. */
export const isItemFile = (entry) => entry.type === 'blob' && typeof entry.name === 'string' && entry.name.endsWith('.md');

// A `dependsOn` value: a flow list of ids, each with or without quotes.
function readDependsOn(value) {
  const match = /^\[(.*)\]$/.exec(value);
  if (!match) return null;
  if (match[1].trim() === '') return [];
  const ids = [];
  for (const raw of match[1].split(',')) {
    const entry = raw.trim();
    const quoted = /^"(.*)"$/.exec(entry) ?? /^'(.*)'$/.exec(entry);
    const id = quoted ? quoted[1] : entry;
    if (!ITEM_ID.test(id)) return null;
    ids.push(id);
  }
  return ids;
}

/**
 * Reads a queue item and checks what the kit uses of it. Other front matter keys
 * are allowed and ignored. Whether `dependsOn` names existing items is checked by
 * the caller, which knows the folder.
 * @typedef {{id: string, status: string, created: string, dependsOn: string[], merge: 'runner'|'owner'|null}} QueueItem
 * @param {string} name the file name in the queue folder
 * @param {string} text
 * @returns {{ok: true, item: QueueItem} | {ok: false, error: string}}
 */
export function parseItem(name, text) {
  /** @returns {{ok: false, error: string}} */
  const bad = (error) => ({ ok: false, error });
  if (typeof text !== 'string') return bad('unreadable');
  const lines = text.split('\n');
  if (lines[0] !== '---') return bad('front matter: no opening line');
  const end = lines.indexOf('---', 1);
  if (end === -1) return bad('front matter: no closing line');
  const fields = new Map();
  for (const line of lines.slice(1, end)) {
    if (line.includes('\r')) return bad('front matter: carriage return');
    if (line.trim() === '' || line.startsWith('#')) continue;
    const match = KEY_LINE.exec(line);
    if (!match) return bad('front matter: a line is not a key');
    if (fields.has(match[1])) return bad(`front matter: repeated key ${match[1]}`);
    fields.set(match[1], match[2].replace(/^[ \t]+|[ \t]+$/g, ''));
  }
  const id = fields.get('id');
  if (id === undefined || !ITEM_ID.test(id)) return bad('id: missing or invalid');
  if (name !== `${id}.md`) return bad('id: differs from the file name');
  const status = fields.get('status');
  if (status === undefined || !STATUS.test(status)) return bad('status: missing or not lowercase words joined by hyphens');
  const created = fields.get('created');
  if (created === undefined || !CREATED.test(created) || Number.isNaN(Date.parse(created))) return bad('created: missing or not an ISO 8601 time');
  /** @type {string[]|null} */
  let dependsOn = [];
  if (fields.has('dependsOn')) {
    dependsOn = readDependsOn(fields.get('dependsOn'));
    if (dependsOn === null) return bad('dependsOn: not a flow list of ids');
  }
  let merge = null;
  if (fields.has('merge')) {
    merge = fields.get('merge');
    if (merge !== 'runner' && merge !== 'owner') return bad('merge: not runner or owner');
  }
  const headings = lines.slice(end + 1).filter((line) => line.startsWith('## '));
  if (headings.length !== HEADINGS.length || !HEADINGS.every((h) => headings.includes(h))) {
    return bad('body: the headings are not exactly Goal, Acceptance criteria and Out of scope');
  }
  return { ok: true, item: { id, status, created, dependsOn, merge } };
}

/**
 * The queue lane of a manifest, for `tend` and `pick`.
 * @param {string|null} manifestText
 * @returns {{ok: true, name: string, lane: import('./manifest.js').Lane} | {ok: false, error: string, detail: string}}
 */
export function queueLane(manifestText) {
  const parsed = parseManifest(manifestText);
  if (!parsed.ok) return { ok: false, error: parsed.code, detail: parsed.errors[0] };
  // A valid manifest has exactly one lane, and it is a queue lane.
  const [name] = Object.keys(parsed.manifest.lanes);
  return { ok: true, name, lane: parsed.manifest.lanes[name] };
}
