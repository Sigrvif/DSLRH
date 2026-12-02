# UPSTREAM-UPDATE.md — Moving DSLRH to a newer DeepSeek Harness release

DSLRH is based on one pinned upstream release (root `package.json`,
`dshFork.base`). This is the procedure for moving it to a newer one without
losing or silently dropping fork work. Two people are involved: the
maintainer, who takes the steps marked **Decision**, and the agent doing the
work, who follows the steps in order and stops at every decision.

Status of this procedure. The survey (§2), the marker audit (§3), the
import commit (§4) and the merge up to the conflict list (§5) were
rehearsed on 2026-12-02 in a throwaway clone, against `dsh-v0.2.2-rc.5`
and `dsh-v0.2.3-alpha.3`. Nothing after the conflict list has been
executed yet. The first real run ends by tightening this file with what it
taught (§10).

## 1. How this repository relates to upstream

- The fork's history begins at one import commit without parents,
  `upstream: deepseek-harness <version> (pristine baseline)`: the release's
  tree, with none of upstream's history. Find the newest import with
  `git log --grep='^upstream: .*(pristine baseline)' --format=%h -1`. The
  pattern is anchored on purpose — a looser `--grep` also matches fork
  commits that merely mention the phrase.
- Upstream's own history is present only through the remote `upstream`
  (`https://github.com/deepseek-ai/deepseek-harness`) and its release tags
  `dsh-v<version>`. The fork follows releases, never `master`.
- A newer release therefore arrives as a **second import commit, parented
  on the previous import**. Merging it into `context-editor` gives git a
  real three-way merge: base = the old upstream tree, ours = the fork,
  theirs = the new upstream.
- The fork's changes are of two kinds ([FORK.md](FORK.md)): new packages
  (§1, files upstream does not have) and marked edits in upstream files
  (§2, every hunk carries a `fork(<topic>):` marker). Only §2 files may
  legitimately conflict.

## 2. Survey, then choose the target

Read-only. Run from the repository root.

```sh
git fetch upstream --tags
git tag -l 'dsh-v*' --sort=-v:refname | head     # releases, newest first
BASE=$(git log --grep='^upstream: .*(pristine baseline)' --format=%h -1)
OLD=dsh-v0.2.2-alpha.2                           # the current base
NEW=dsh-v<candidate>
git rev-list --count "$OLD..$NEW"                # upstream commits
git diff --shortstat "$OLD" "$NEW"               # files and lines
git show "$NEW:package.json" | grep -A2 engines  # Node requirement
```

What upstream did, in order of usefulness:

1. The release notes on GitHub, one page per release from alpha to rc:
   `gh release list -R deepseek-ai/deepseek-harness -L 30` lists them,
   `gh release view dsh-v<version> -R deepseek-ai/deepseek-harness` reads
   one. Read every release between `OLD` and `NEW`.
2. Upstream's own migration guides, where a release has them:
   `git ls-tree -r --name-only "$NEW" docs/upgrade-guide`.
3. Upstream's change to its root instructions, which the fork replaced:
   `git diff "$OLD" "$NEW" -- AGENTS.md` (24 changed lines between the current
   base and `dsh-v0.2.3-alpha.3`).
4. What changed in the areas the fork's posture lives in:
   `git diff --stat "$OLD" "$NEW" -- packages/bundle packages/sandbox \
   packages/compaction packages/session packages/session-log-deepseek`.

How much of the fork's work upstream has touched as well:

```sh
comm -12 <(git diff --name-only "$BASE" HEAD | sort) \
         <(git diff --name-only "$OLD" "$NEW" | sort) | tee /tmp/overlap.txt | wc -l
```

**Decision 1 — the target.** The two candidates as surveyed on 2026-12-02:

| | `dsh-v0.2.2-rc.5` | `dsh-v0.2.3-alpha.3` |
|---|---|---|
| Published | 2026-11-18 | 2026-11-28 (upstream's `master` at survey time) |
| Upstream commits since the fork's base | 2,053 | 5,551 |
| Files changed | 5,773 | 12,922 |
| Node requirement | `>=24.9.0` — the bundles ship 24.22.1 | `^24.22.3 \|\| >=26.13.1` — newer than the bundled Node |
| Fork-edited files upstream touched too | 472 | 535 |
| Conflicted files in the trial merge | 247, of which 184 recorded-session fixtures | 355, of which 257 fixtures |
| Fork-edited files upstream deleted | fixtures only | fixtures, `ui-jobs/JobListAction.tsx`, `web-app/tests/browser-open.spec.ts` |
| Collides with the fork's `mcp-manager` | yes | yes |

Either target is a job of several sessions. The 0.2.2 line is the smaller
step and keeps the bundled Node; the 0.2.3 line needs the runtime refreshed
on both platforms (§10).

## 3. Prepare

**Close the marker backlog first.** A fork hunk without its `fork(...)`
marker cannot be found again after a merge. List the fork-edited upstream
files that upstream changed too and whose fork-side diff adds no marker:

```sh
while IFS= read -r f; do
  case "$f" in snapshots/*|*.json|*.jsonl|*.snap|pnpm-lock.yaml) continue ;; esac
  git diff "$BASE" HEAD -- "$f" | grep -E '^\+' | grep -q -E 'fork\(' || echo "$f"
done < /tmp/overlap.txt
```

The list mixes files that are fine — generated files (their headers say so),
JSON that cannot carry comments — with real source edits. For every real
source edit, add the marker and its FORK.md §2 row, in a commit of its own,
before the merge. At the 2026-12-02 survey the backlog against
`dsh-v0.2.3-alpha.3` held 25 source, test and locale files, among them
`packages/llm/llm-pi-ai/src/adapter.ts` (the quota-reset timezone argument),
`packages/spill/spill-local/src/index.ts` and
`packages/client/ui-chat/src/client/locale.ts`.

Then:

- A clean tree at the released HEAD, and its commit noted down for §5:
  `PRE=$(git rev-parse HEAD)`. The shell variable will not survive the
  session; write the value into the working notes.
- A branch for the work, pushed at once so it survives the machine:
  `git switch -c upstream-<version>`.
- The fork identity on every git command that writes —
  `git -c user.name=fork -c user.email=fork@local …`. Without it even
  `git merge` refuses to start.
- A test baseline from before the merge, to compare against afterwards: the
  per-package results for the fork's packages and for every package the
  merge will touch. Per-package runs are the comparable unit; the whole
  corpus carries about 14 known cross-file isolation failures.

## 4. Import the release as a baseline commit

```sh
git switch -c "baseline-$NEW" "$BASE"
git read-tree -u --reset "$NEW"    # index and work tree := the release's tree
git -c user.name=fork -c user.email=fork@local commit \
  -m "upstream: <version> (pristine baseline)"
git diff --stat "$NEW" HEAD        # must print nothing
```

The commit sits on the previous import, so it contains exactly upstream's
change from the old release to the new one. Never edit anything in it. Make
it with `git read-tree`, as above: it keeps every tracked file, whereas the
first import, made from an unpacked tree, lost four files that matched
ignore patterns.

## 5. Merge, then resolve by class

```sh
git switch context-editor
git -c user.name=fork -c user.email=fork@local merge --no-ff --no-commit "baseline-$NEW"
git status --porcelain | grep -E '^(UU|AA|UD|DU|AU|UA|DD)' > /tmp/conflicts.txt
wc -l < /tmp/conflicts.txt
```

Resolve by class, never file by file in the order they come. `ours` is the
fork, `theirs` is upstream.

| Class | Recognize it by | Resolution |
|---|---|---|
| Recorded-session fixtures | `snapshots/**`, `apps/*/tests/**/expected/**`, `*.expected.*`, `*.snapshot.ts` | Never merge by hand. Take upstream's side (`git checkout --theirs -- <path>`), finish the merge, then refresh the recordings (§8). |
| Generated catalogs and docs | `docs/*-catalog.*`, `docs/persistence-schema.json`, `docs/event-producer-consumer.*`, `apps/cli/composition.md`, `known-event-types.ts`, `slot-catalog.ts`, `api-catalog.ts`, `tsconfig.base.json` | Take upstream's side, then run the generator (§6). Two generated files are never hand-merged. |
| `pnpm-lock.yaml` | | Take upstream's side; `pnpm install` adds the fork's packages back (§6). |
| Fork-marked source and config | `packages/**` carrying `fork(...)` markers: the bundle patches, `ui-settings-*`, `ui-sidebar-*`, `shell/tool-bash` and `tool-pwsh`, `llm-pi-ai`, … | Keep every `fork(...)` hunk and take upstream's changes around it. Where both touch the same lines, upstream's new behavior comes in and the fork's reason (the row's *Why* column in FORK.md) is re-applied on top — or deliberately given up (**Decision 3**: record it in FORK.md). |
| `tsconfig.host.json`, `tsconfig.client.json` | hand-maintained project reference lists | The union: upstream's new references plus the fork's. |
| Fork-extended tooling | `scripts/*.ts` gates, `scripts/no-unknown-casts.baseline.json`, `scripts/product-package-policy.ts`, `scripts/translation-pairing.manifest.json` | Keep the fork's hunks and re-extend them for what upstream added (§7). |
| `AGENTS.md`, `README.md`, `README.zh.md`, `LICENSE` | files the fork replaced | Keep the fork's (`git checkout --ours -- <path>`), then port by hand what matters from upstream's diff of the same file (§2, item 3). The vendoring sentence that `rescope-vendor` checks must survive (§7). |
| Deleted upstream (`UD`) | the fork edited a file the release removed | Find where upstream moved the code — `git log --oneline --diff-filter=D "$OLD..$NEW" -- <path>` names the commit, its subject says where — re-apply the fork's hunk there, and update the FORK.md row. Known for 0.2.3: the jobs popover (`ui-jobs/JobListAction.tsx`, the auto-open of 2.4.27) moved into the Session panel's `JobsSection.tsx`. |
| Added on both sides (`AA`) | the same new path on both sides | **Decision 2.** The only case in both trial merges is `packages/mcp/mcp-manager`. |
| Anything else | | Stop. It is a fork edit without a marker or without a FORK.md row: fix FORK.md first, then resolve it as fork-marked. |

For one fork-marked file, `git diff -- <file>` shows only the conflicting
regions; `git diff "$OLD" "$NEW" -- <file>` shows what upstream changed.
The check that no fork hunk was lost comes right after the merge commit,
before anything is built:

```sh
git diff --name-only "$NEW" HEAD | sort > /tmp/after.txt
git diff --name-only "$OLD" "$PRE" | sort > /tmp/before.txt
diff /tmp/before.txt /tmp/after.txt
```

The two lists describe the same thing — the fork's delta, once against the
old upstream and once against the new — so they may differ only where
upstream deleted or moved a file (class `UD`) or made the same change
itself. A file missing from `after.txt` is one of those, or it lost its
fork hunk; `git diff "$OLD" "$NEW" -- <path>` tells which.

**Decision 2 — the MCP manager.** Upstream ships `@deepseek-ai/dsh-mcp-manager`
at the path and under the name of the fork's own package (added between
`dsh-v0.2.2-rc.1` and `dsh-v0.2.2-rc.5`). Upstream's is a `McpServerManager`
service of about 600 lines: a volatile `config.servers` entry per server —
add, edit, enable, disable, delete and probe at runtime, editable through
Settings — plus servers that installed plugins register for their own
lifetime. The fork's is a function plugin backed by the `mcp_servers`
storage domain, with a `mcpManager` remote, its own Settings page
`ui-settings-mcp` (2.4.14) and broker mode (2.4.15: per-agent deny masks and
the `mcp_search_tools` / `mcp_describe_tool` / `mcp_execute_tool` trio).
Both cannot exist under one name. The recommended outcome is to take
upstream's manager as the base, since upstream will maintain it from here,
and port onto it what the fork's has and upstream's lacks: broker mode, the
Settings page (re-pointed, or dropped where upstream's UI covers it), and a
first-boot migration of users' `mcp_servers` definitions into
`config.servers`. Check the result against the fork posture — no sandbox,
and `npx`-based servers spawning through the bundled Node. Record the
outcome in FORK.md §1.

**Decision 3 — where upstream's change and a fork change meet in the same
lines.** The default is upstream's behavior with the fork's reason
re-applied on top. Give a fork change up only where upstream's version
serves the same purpose — the row's *Why* column says what that purpose
is. A change given up leaves §2 with the release noted, and its test goes
with it.

## 6. Regenerate the derived files

Never edit a derived file by hand after a merge; the generators are the
only writer. §5 ends with the merge commit; the regenerated files are
committed on their own. The gate graph and the build run only at a clean
HEAD.

```sh
pnpm install
pnpm exec tsx scripts/generate-typert.ts
pnpm run doc-sync        # a failing generator names itself in its message
pnpm run hygiene
pnpm run lint
```

For a failing `verify-*` gate, run the `gen-*` script of the same name
without `--check` — `verify-config-catalog` is satisfied by
`pnpm exec tsx scripts/gen-config-catalog.ts` — then run the gate again.
Known from earlier fork changes: `gen-persistence-catalog.ts` writes the
persistence catalog, `docs/persistence-schema.json` and
`known-event-types.ts`; `gen-doc-graphs.ts` writes
`docs/event-producer-consumer.*` and `apps/cli/composition.md`;
`gen-client-catalog.ts` writes `slot-catalog.ts`; `gen-cordis-catalog.ts`
writes `api-catalog.ts`; `gen-tsconfig-paths.ts` writes
`tsconfig.base.json`, where the fork's hand-written aliases sit beside the
generator's region and must survive. Two baselines are maintained by hand:
`scripts/no-unknown-casts.baseline.json` (the union of both sides) and the
translation-pairing records — upstream's new documents arrive paired, so
re-record only the pairs the merge touched:
`pnpm exec tsx scripts/verify-translation-pairing.ts --write <pair files>`.

## 7. Re-assert the fork posture

Upstream keeps developing what the fork removes or changes — the sandbox
packages exist in both candidates. After the merge, check every posture
row of FORK.md §2 against the merged composition, not against upstream's
prose:

- No sandbox, confinement or permission presets: the rows in
  `packages/bundle/base/cordis.patch.yml`, `packages/bundle/web-app/cordis.patch.yml`
  and the presets; `packages/bundle/base/tests/base.spec.ts` pins it.
- Engine auto-compaction off, session-log upload off, the stream idle
  timeout, the DeepSeek routes sorted last, the branding, Files-by-default —
  each is a §2 row with its test.
- Packages upstream added: a role in `scripts/product-package-policy.ts`
  where `verify-product-use` asks for one.
- Recorded scenarios that need a capability the fork removed:
  `Scenario.forkSkip` with the mapped reason
  (`packages/test-support/session-snapshot/src/suite.ts`).
- `pnpm run rescope-vendor:check`: upstream may have added or moved exact
  edits; the vendoring sentence in the root `AGENTS.md` must survive.

**Decision 4 — new upstream behavior that touches the machine or the
network.** Upstream's new features arrive mounted by default in its
compositions. Anything that writes outside `DSH_HOME`, spawns a process,
or reaches an endpoint the fork's users did not have before stays off in
the shipped patches until it has its row in `docs/dslrh/03-host-and-network.md`
— the rule that documentation set was created for.

## 8. Tests and wire checks

1. Run `pnpm run build:native-system` once — the `test` script does it, a
   bare `vitest run` does not. Then the fork's suites, per package: every
   package of FORK.md §1 and the §2 packages whose source changed.
2. Upstream's suites, per package: no failure that the §3 baseline did not
   already have.
3. The recorded sessions, refreshed first and then green in a plain run:
   `pnpm run test:snapshot:refresh`, `pnpm run test:expected:refresh` and
   `pnpm run test:web:refresh`, then `DSH_EXAMPLE_MODE=lib pnpm run test:snapshot`,
   `pnpm run test:expected` and `pnpm run test:web:built`.
4. The gate graph at a clean HEAD:
   `NODE_OPTIONS=--max-old-space-size=8192 pnpm run build --serial`, then
   `pnpm run typecheck`, `pnpm run lint`, `pnpm run hygiene`,
   `pnpm run doc-sync`.
5. Every fork feature on an assembled tree, over the wire
   ([bundle-tools/README.md](bundle-tools/README.md#verifying-a-feature-against-a-built-tree)),
   because upstream changed the code around all of them: Context Editor (an
   edit and an exclusion each change the next request), Context Fold
   (compress changes the next request, decompress restores it), the workflow
   skills (bootstrap, the catalog narrowing by stage, `/spec approve`), the
   MCP manager (add and enable a server; the broker trio while broker mode
   is on), jobs (the pid in the popover, a sentinel report), the per-turn
   change report, the branding. The UI itself comes up as the fork ships
   it: dark theme, no first-run dialogs, the Context tab present.

## 9. Upgrade safety for users

- Compare `SESSION_FORMAT_VERSION` and `docs/session-format-status.md`
  between `OLD` and `NEW` (the version stayed 4 through
  `dsh-v0.2.3-alpha.3`) and read what upstream added under
  `docs/persistence-changes/` for same-version type changes; the rule for
  acknowledging one is
  [docs/cookbook/reviewing-persistence-type-changes.md](docs/cookbook/reviewing-persistence-type-changes.md).
- Open a `dsh-home` copied from the previous DSLRH release with the new
  build: the sessions are listed and resume, Settings are intact (the
  profile patch), credentials are read, and the MCP definitions survived
  (migrated — Decision 2).
- Audit `docs/dslrh/03-host-and-network.md` against the merged composition.
  Anything machine-touching upstream added — ACLs, installers, telemetry —
  must stay off, and every new endpoint or process gets its row.
- Update `docs/dslrh/` wherever behavior changed, and
  `docs/dslrh/05-fork-changes.md` in particular: the differences are now
  relative to the new base.

## 10. Release, then record

- The version fields: `dshFork.version` (the next one), `dshFork.base` and
  `dshFork.upstreamRelease` (the new release), in the root `package.json`;
  `bundle/VERSION.txt`; the upgrade section of `bundle/README.md`.
- FORK.md, re-verified against the new base:
  `git diff --stat "$NEW" HEAD -- packages apps scripts tsconfig.host.json tsconfig.client.json`
  must list only §1 additions and §2 files.
- If the Node requirement rose, refresh `node/` in both trees from an
  official Node build of that version for each platform, and name the
  version in `bundle/README.md`. `verify-trees.sh` checks that a runtime is
  present, not which version it is.
- Then the standard flow in [bundle-tools/README.md](bundle-tools/README.md).
  A new base earns a full wire pass, not a spot check.
- Last, this file: replace the §2 table with what the run found, keep the
  lessons, and drop the numbers that no longer apply.
