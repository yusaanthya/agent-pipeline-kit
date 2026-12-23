// The only place that spawns a process.
// `execFile` with an argument array and `shell: false`; never a command
// string, never a shell.
import { execFile } from 'node:child_process';

const ALLOWED = new Set(['git', 'gh']);

/**
 * @param {'git'|'gh'} cmd
 * @param {string[]} args
 * @param {{cwd?: string, maxBuffer?: number, timeoutMs?: number, input?: string}} [options] `input` is written to standard input
 * @returns {Promise<{stdout: Buffer, stderr: Buffer, code: number}>} resolves on any exit code;
 *   rejects when the process cannot be started, times out or exceeds maxBuffer
 */
export function run(cmd, args, { cwd, maxBuffer = 256 * 1024 * 1024, timeoutMs = 120_000, input } = {}) {
  if (!ALLOWED.has(cmd)) return Promise.reject(new Error(`refusing to spawn ${cmd}`));
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    return Promise.reject(new Error('arguments must be an array of strings without NUL'));
  }
  if (input !== undefined && typeof input !== 'string') return Promise.reject(new Error('input must be a string'));
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, {
      cwd,
      maxBuffer,
      timeout: timeoutMs,
      shell: false,
      encoding: 'buffer',
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        reject(new Error(`${cmd} failed: ${error.killed ? 'timed out' : error.message}`, { cause: error }));
      } else {
        resolve({ stdout, stderr, code: typeof error?.code === 'number' ? error.code : 0 });
      }
    });
    if (input !== undefined) {
      // A process that exits before it reads its input must not crash this one.
      // `child.stdin` is absent when the process cannot be started at all; that
      // case is recorded, not handled (docs/threat-model.md, "Recorded from reviews").
      const stdin = /** @type {import('node:stream').Writable} */ (child.stdin);
      stdin.on('error', () => {});
      stdin.end(input);
    }
  });
}
