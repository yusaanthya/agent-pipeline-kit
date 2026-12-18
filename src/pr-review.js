#!/usr/bin/env node
// Offline, advisory only. No live collectors or write commands.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { decide } from './core/review-decision.js';
import { replay } from './core/review-replay.js';

const usage = [
  'usage: pr-review decide --snapshot FILE',
  '       pr-review replay --cases DIR',
].join('\n');

async function readJson(path) {
  const text = await readFile(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON in ${path}`);
  }
}

async function readCases(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const cases = [];
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (!entry.name.endsWith('.json')) continue;
    const path = join(dir, entry.name);
    if (!entry.isFile()) throw new Error(`expected a regular case file: ${path}`);
    cases.push(await readJson(path));
  }
  return cases;
}

async function main(args) {
  const [command, flag, path] = args;
  if (args.length !== 3 || !path || path.startsWith('--')) throw new Error(usage);
  if (command === 'decide' && flag === '--snapshot') {
    const result = decide(await readJson(path));
    console.log(JSON.stringify(result));
    return result.action === 'ready' ? 0 : 1;
  }
  if (command === 'replay' && flag === '--cases') {
    const report = replay(await readCases(path), decide);
    console.log(JSON.stringify(report));
    return report.summary.mismatches === 0 ? 0 : 1;
  }
  throw new Error(usage);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
