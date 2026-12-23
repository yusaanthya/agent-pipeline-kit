# agent-pipeline-kit

A command-line tool for coding-agent pipelines on GitHub: a merge gate, and the queue steps of an unattended run. It evaluates a pull request against repository policy, GitHub Actions checks, and Codex review evidence for the PR head, tends the open queue pull requests, and picks the next queue item. Use it before a merge, in each run of a queue, or to audit merged pull requests.

## How repositories share it

One public copy of the kit serves every repository that uses it.

```mermaid
flowchart TD
  subgraph KIT["agent-pipeline-kit: public, one copy"]
    k["Decision logic and its tests"]
  end
  subgraph REPO["Each consumer repository keeps"]
    m["Policy as data<br/>.agent-line/manifest.json<br/>pins one kit commit"]
    q["Work queue<br/>.agent-line/queue/<br/>one pull request per item, on a claude/item-ID branch"]
    p["Its own run procedure"]
  end
  subgraph RUN["A scheduled agent run"]
    r1["Read the manifest"] --> r2["Fetch the kit at the pinned commit"] --> r3["kit commands: tend, merge, pick"]
  end
  gh[("GitHub<br/>checks and review on each pull request")]
  owner(["Owner"])
  k -. "referenced by commit SHA, never vendored" .-> m
  m --> r1
  q --> r3
  p --> r3
  gh -- "evidence" --> r3
  r3 -- "merges only on a merge verdict" --> gh
  owner -- "approves pin and policy changes" --> m
  owner -- "decides what the gate holds" --> gh
```

A consumer's manifest starts like this ([whole example](examples/manifest.json)):

```json
{
  "schema": 1,
  "kit": "0123456789abcdef0123456789abcdef01234567",
  "checks": ["check"]
}
```

The names in the picture are checked, not only drawn: the paths, the branch prefix and the commands must match the code, and the snippet must match the example ([the documentation checks](test/docs.test.js)). What `merge` refuses to write is described under [Commands](docs/gate.md#commands) and tested by [the merge scenarios](test/scenarios/merge.test.js). The rest is each consumer's own procedure, which the kit does not check.

## Run the gate

Use Node.js 22 or newer, Git, and an authenticated GitHub CLI (`gh`) with read access to the target repository, and write access for `merge`. Except for `audit`, use a trusted local clone of the target repository with `origin` pointing to that same repository and enough history to resolve the relevant commits. There are no npm dependencies to install.

Run from the kit checkout and replace the repository, PR number, clone path, and dates with your own values. These commands assume a configured queue lane targeting `preview`. For live evaluation, pick an open PR with a `claude/item-<id>` head. For replay, pick a merged PR.

```sh
node src/cli.js evaluate --repo OWNER/REPO --pr 123 --repo-dir /path/to/repo
node src/cli.js replay --repo OWNER/REPO --pr 122 --repo-dir /path/to/repo
node src/cli.js backtest --repo OWNER/REPO --repo-dir /path/to/repo --since 2026-11-01 --until 2026-11-08 --base preview
node src/cli.js merge --repo OWNER/REPO --pr 123 --repo-dir /path/to/repo
node src/cli.js audit --repo OWNER/REPO --base preview --from 0123456789abcdef0123456789abcdef01234567
npm test
npm ci --ignore-scripts && npm run typecheck # development only; running the kit needs no install
```

## Commands

| Command | What it does | Described in |
| --- | --- | --- |
| `evaluate` | Judges an open pull request and prints the verdict and the evidence. | [The gate](docs/gate.md#commands) |
| `replay` | Reconstructs the verdict of one merged pull request. | [The gate](docs/gate.md#commands) |
| `backtest` | Replays the pull requests merged in a period. | [The gate](docs/gate.md#commands) |
| `merge` | Squash-merges a pull request, or adds it to the merge queue, when the verdict is `merge`. | [The gate](docs/gate.md#commands) |
| `tend` | Says what a run does next for the open queue pull requests. | [Tend and pick a queue](docs/queue.md) |
| `pick` | Says which queue item a run claims next. | [Tend and pick a queue](docs/queue.md) |
| `audit` | Reports commits on a base branch that no GitHub merge of a pull request made. | [Audit a base branch](docs/audit.md) |

The manifest and its policy are in [Configure policy](docs/gate.md#configure-policy), how to read a verdict in [Interpret results and adopt the gate](docs/gate.md#interpret-results-and-adopt-the-gate), what the kit does and does not protect against in the [threat model](docs/threat-model.md), and where the consumer repositories are moving in the [migration target](docs/migration.md).

## Try an interactive review offline

The separate `pr-review` command reads local JSON and recommends the next step
for an interactive review. It can also compare labelled cases to earlier skill
decisions. It never calls GitHub, modifies PRs or grants permission to merge.

```sh
node src/pr-review.js decide --snapshot examples/pr-review/snapshot.json
node src/pr-review.js replay --cases examples/pr-review/cases
```

See [snapshot fields and replay metrics](examples/pr-review/README.md).
The gate's existing `replay --repo … --pr …` still reconstructs a merged PR.

## License

[MIT](LICENSE)
