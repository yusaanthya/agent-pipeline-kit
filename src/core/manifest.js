// Manifest, schema version 1. Any invalid manifest is
// `blocked:manifest`. Unknown keys are invalid at every level.
import { NO_BLOCKING } from './constants.js';
import { validatePattern } from './glob.js';
import { validateLinePattern } from './content.js';

const BRANCH = /^[A-Za-z0-9._/-]+$/;
const LANE_NAME = /^[a-z][a-z0-9-]*$/;
const MARKER_PREFIX = 'Auto-Merged-By: ';

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function branchError(value) {
  if (typeof value !== 'string' || !BRANCH.test(value) || value.startsWith('-') ||
      value.startsWith('/') || value.includes('..')) {
    return `invalid branch name: ${JSON.stringify(value)}`;
  }
  return null;
}

function checkKeys(obj, required, optional, where, errors) {
  for (const key of Object.keys(obj)) {
    if (!required.includes(key) && !optional.includes(key)) errors.push(`${where}: unknown key "${key}"`);
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) errors.push(`${where}: missing key "${key}"`);
  }
}

function checkPatterns(value, where, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${where}: must be an array of patterns`);
    return;
  }
  for (const pattern of value) {
    const error = validatePattern(pattern);
    if (error !== null) errors.push(`${where}: ${error}`);
  }
}

// An array of `{glob, <field>}` entries; `field` is checked by `checkField`.
function checkRuleEntries(value, where, field, checkField, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${where}: must be an array`);
    return;
  }
  value.forEach((entry, index) => {
    const at = `${where}[${index}]`;
    if (!isObject(entry)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    checkKeys(entry, ['glob', field], [], at, errors);
    if (Object.hasOwn(entry, 'glob')) {
      const error = validatePattern(entry.glob);
      if (error !== null) errors.push(`${at}.glob: ${error}`);
    }
    if (Object.hasOwn(entry, field)) checkField(entry[field], `${at}.${field}`, errors);
  });
}

function checkLinePattern(value, where, errors) {
  const error = validateLinePattern(value);
  if (error !== null) errors.push(`${where}: ${error}`);
}

// Content rules. They only add holds.
function checkContentRules(rules, errors) {
  if (!isObject(rules)) {
    errors.push('content_rules: must be an object');
    return;
  }
  checkKeys(rules, [], ['hold_on_add_delete', 'hold_on_line_change'], 'content_rules', errors);
  if (Object.hasOwn(rules, 'hold_on_add_delete')) checkPatterns(rules.hold_on_add_delete, 'content_rules.hold_on_add_delete', errors);
  if (Object.hasOwn(rules, 'hold_on_line_change')) {
    checkRuleEntries(rules.hold_on_line_change, 'content_rules.hold_on_line_change', 'pattern', checkLinePattern, errors);
  }
}

function checkLane(name, lane, errors) {
  const where = `lanes.${name}`;
  if (!isObject(lane)) {
    errors.push(`${where}: must be an object`);
    return;
  }
  checkKeys(lane, ['kind', 'base', 'auto_merge', 'tier', 'marker'], ['freeze_while_open', 'max_fix_rounds', 'max_open', 'merge'], where, errors);
  if (Object.hasOwn(lane, 'kind') && lane.kind !== 'queue') errors.push(`${where}.kind: must be "queue"`);
  if (Object.hasOwn(lane, 'base')) {
    const error = branchError(lane.base);
    if (error) errors.push(`${where}.base: ${error}`);
  }
  if (Object.hasOwn(lane, 'auto_merge') && typeof lane.auto_merge !== 'boolean') {
    errors.push(`${where}.auto_merge: must be a boolean`);
  }
  if (Object.hasOwn(lane, 'tier')) {
    const tier = lane.tier;
    if (!isObject(tier)) {
      errors.push(`${where}.tier: must be an object`);
    } else {
      checkKeys(tier, ['default', 'auto'], [], `${where}.tier`, errors);
      if (Object.hasOwn(tier, 'default') && tier.default !== 'hold') errors.push(`${where}.tier.default: must be "hold"`);
      if (Object.hasOwn(tier, 'auto')) checkPatterns(tier.auto, `${where}.tier.auto`, errors);
    }
  }
  if (Object.hasOwn(lane, 'max_fix_rounds')) {
    const n = lane.max_fix_rounds;
    if (n !== null && !(Number.isSafeInteger(n) && n > 0)) {
      errors.push(`${where}.max_fix_rounds: must be a positive integer or null`);
    }
  }
  if (Object.hasOwn(lane, 'max_open')) {
    const n = lane.max_open;
    if (!(Number.isSafeInteger(n) && n > 0)) errors.push(`${where}.max_open: must be a positive integer`);
  }
  if (Object.hasOwn(lane, 'freeze_while_open')) {
    const freeze = lane.freeze_while_open;
    if (!isObject(freeze)) {
      errors.push(`${where}.freeze_while_open: must be an object`);
    } else {
      checkKeys(freeze, ['head', 'base'], [], `${where}.freeze_while_open`, errors);
      for (const key of ['head', 'base']) {
        if (Object.hasOwn(freeze, key)) {
          const error = branchError(freeze[key]);
          if (error) errors.push(`${where}.freeze_while_open.${key}: ${error}`);
        }
      }
    }
  }
  // The merge route. A queued pull request lands after the hand-off, so the freeze could not be honoured.
  if (Object.hasOwn(lane, 'merge') && lane.merge !== 'direct' && lane.merge !== 'queue') {
    errors.push(`${where}.merge: must be "direct" or "queue"`);
  }
  if (lane.merge === 'queue' && Object.hasOwn(lane, 'freeze_while_open')) {
    errors.push(`${where}.merge: "queue" cannot be combined with freeze_while_open`);
  }
  if (Object.hasOwn(lane, 'marker')) {
    const marker = lane.marker;
    if (typeof marker !== 'string' || !marker.startsWith(MARKER_PREFIX) || /[\r\n]/.test(marker) ||
        marker.slice(MARKER_PREFIX.length).trim() === '') {
      errors.push(`${where}.marker: must be one line starting with "${MARKER_PREFIX}" followed by text`);
    }
  }
}

/**
 * @typedef {object} Lane                  a lane of a valid manifest
 * @property {'queue'} kind
 * @property {string} base
 * @property {boolean} auto_merge
 * @property {{default: 'hold', auto: string[]}} tier
 * @property {string} marker
 * @property {{head: string, base: string}} [freeze_while_open]
 * @property {number|null} [max_fix_rounds]
 * @property {number} [max_open]
 * @property {'direct'|'queue'} [merge]
 *
 * @typedef {object} Manifest              a valid manifest
 * @property {1} schema
 * @property {string} kit
 * @property {string[]} checks
 * @property {'no_blocking'} codex_clean
 * @property {string[]} hold_paths
 * @property {{hold_on_add_delete?: string[], hold_on_line_change?: {glob: string, pattern: string}[]}} [content_rules]
 * @property {Record<string, Lane>} lanes
 */

/**
 * @param {string|null} text
 * @returns {{ok: true, manifest: Manifest} | {ok: false, code: 'manifest-missing'|'manifest-json'|'manifest-invalid', errors: string[]}}
 */
export function parseManifest(text) {
  if (text === null || text === undefined) {
    return { ok: false, code: 'manifest-missing', errors: ['the manifest file does not exist'] };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    return { ok: false, code: 'manifest-json', errors: [`not valid JSON: ${error.message}`] };
  }
  const errors = [];
  if (!isObject(manifest)) {
    return { ok: false, code: 'manifest-invalid', errors: ['the manifest must be a JSON object'] };
  }
  checkKeys(manifest, ['schema', 'kit', 'checks', 'codex_clean', 'hold_paths', 'lanes'], ['content_rules'], 'manifest', errors);
  if (Object.hasOwn(manifest, 'schema') && manifest.schema !== 1) errors.push('schema: must be 1');
  if (Object.hasOwn(manifest, 'kit') && !(typeof manifest.kit === 'string' && /^[0-9a-f]{40}$/.test(manifest.kit))) {
    errors.push('kit: must be 40 lowercase hex characters');
  }
  if (Object.hasOwn(manifest, 'checks')) {
    const checks = manifest.checks;
    const ok = Array.isArray(checks) && checks.length > 0 && checks.every((c) => typeof c === 'string' && c !== '');
    if (!ok) errors.push('checks: must be a non-empty array of check names');
  }
  if (Object.hasOwn(manifest, 'codex_clean') && manifest.codex_clean !== NO_BLOCKING) errors.push(`codex_clean: must be "${NO_BLOCKING}"`);
  if (Object.hasOwn(manifest, 'hold_paths')) checkPatterns(manifest.hold_paths, 'hold_paths', errors);
  if (Object.hasOwn(manifest, 'content_rules')) checkContentRules(manifest.content_rules, errors);
  if (Object.hasOwn(manifest, 'lanes')) {
    const lanes = manifest.lanes;
    if (!isObject(lanes) || Object.keys(lanes).length === 0) {
      errors.push('lanes: must be an object with at least one lane');
    } else {
      let queueLanes = 0;
      for (const [name, lane] of Object.entries(lanes)) {
        if (!LANE_NAME.test(name)) errors.push(`lanes: invalid lane name ${JSON.stringify(name)}`);
        if (isObject(lane) && lane.kind === 'queue') queueLanes += 1;
        checkLane(name, lane, errors);
      }
      if (queueLanes > 1) errors.push('lanes: at most one lane may have kind "queue"');
    }
  }
  if (errors.length > 0) return { ok: false, code: 'manifest-invalid', errors };
  return { ok: true, manifest };
}
