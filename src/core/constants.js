// Constants of the gate.

// The trusted Codex bot. Both values must match for an item to be trusted.
// Copied from scripts/codex-review-gate.mjs in quorum-election-simulator.
export const CODEX_BOT = Object.freeze({ id: 199175422, login: 'chatgpt-codex-connector[bot]' });

// app.slug of check runs created by GitHub Actions.
export const ACTIONS_APP_SLUG = 'github-actions';

// Paths whose change always needs the owner. Lowercase.
export const FLOOR = Object.freeze([
  // CI and pipeline
  '.github/**',
  '.agent-line/**',
  // Agent configuration
  '**/.claude/**',
  '**/.codex/**',
  '**/.agents/**',
  '**/claude*.md',
  '**/agents*.md',
  '**/.mcp.json',
  // Editor, shell and git hooks
  '**/.vscode/**',
  '**/.idea/**',
  '**/.envrc',
  '**/.husky/**',
  '**/.githooks/**',
  '**/git-hooks/**',
  // git attributes
  '**/.gitattributes',
  '**/.gitmodules',
  // Package manager configuration
  '**/.npmrc',
  '**/.yarnrc',
  '**/.yarnrc.yml',
  // Dependency manifests and lockfiles
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/bun.lock',
  '**/bun.lockb',
  '**/go.mod',
  '**/go.sum',
  '**/go.work',
  '**/go.work.sum',
  '**/cargo.toml',
  '**/cargo.lock',
  '**/pyproject.toml',
  '**/poetry.lock',
  '**/pipfile',
  '**/pipfile.lock',
  '**/uv.lock',
  '**/requirements*.txt',
  '**/gemfile',
  '**/gemfile.lock',
]);

// A content rule reads at most 1 MiB per blob.
export const CONTENT_MAX_BYTES = 1048576;

// Deepest nesting of a JSON file that `keys_only` reads. JSON.parse can recur
// only as far as the remaining stack allows, so a fixed cap keeps live and
// replay in agreement.
export const JSON_MAX_DEPTH = 512;

export const HALT_LABEL = 'pipeline-halt';

export const QUEUE_BRANCH = /^claude\/item-([a-z0-9][a-z0-9-]*)$/;
export const QUEUE_DIR = '.agent-line/queue';
export const REPORT_DIR = '.agent-line/reports';

// A batch test branch: `claude/batch-<base tip SHA>-<n>`. It never matches QUEUE_BRANCH.
export const BATCH_BRANCH = /^claude\/batch-([0-9a-f]{40})-([1-9]\d*)$/;
export const BATCH_BRANCH_PREFIX = 'claude/batch-';
// The line of a batch test commit's message that names the base tip it was built on.
export const BATCH_BASE_LINE = /^Batch-Base: ([0-9a-f]{40})$/;
// The line `merge` adds to a squash commit that was merged on batch evidence.
export const BATCH_TRAILER = 'Batch-Tested: ';
// The most merge steps read from a batch test commit.
export const BATCH_MAX_STEPS = 64;

// Verdict precedence. The first match wins. `blocked` stands for every `blocked:*`
// verdict and `wait` for `wait:ci`, `wait:codex` and `wait:mergeable`. `wait:batch`
// ranks below the fixes, so that a pull request with its own failure is fixed first.
export const VERDICT_ORDER = Object.freeze([
  'wait:halt',
  'wait:freeze',
  'blocked',
  'hold:owner',
  'hold:strong-review',
  'wait',
  'fix:ci',
  'fix:codex',
  'update:base',
  'wait:batch',
  'test:batch',
  'merge',
]);
