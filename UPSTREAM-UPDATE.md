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
taught (§10). §11 is the other way upstream work comes in — single
commits ported while the base stays put — and it **has** been executed:
the 2.4.39 port of 2026-12-03, whose ledger is in [11.7](#117-ledger-of-the-2439-port).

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
  legitimately conflict. A third kind is not the fork's own work: hunks
  ported byte-for-byte from newer upstream commits (§11). They carry no
  marker, they merge clean, and the port ledger in
  [11.7](#117-ledger-of-the-2439-port) is their record.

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
| Ported upstream hunks | a conflict in a file the [§11 ledger](#117-ledger-of-the-2439-port) names, whose region is upstream's own text | Verbatim ports do not conflict. If one does, ours is upstream's *older* text (upstream changed the same lines again after the ported commit): take upstream's side. An adapted port conflicts like any fork-marked hunk and must already have its FORK.md §2 row. |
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

## 11. Selective ports ahead of a release

§2–§10 move the whole base. This section moves single commits: chosen fixes
and features come in from upstream's later releases while `dshFork.base`,
`dshFork.upstreamRelease` and the import commit stay where they are. It was
written from the 2.4.39 port of 2026-12-03 — upstream head `841f76d3c5`
(`dsh-v0.2.3-alpha.3`), 642 first-parent commits surveyed, 41 PRs ported —
and says what that run did, including what it had to redo.

### 11.1 Rules

1. **Nothing comes in because it exists upstream.** Every ported PR names
   the reason it is wanted; the ledger ([11.7](#117-ledger-of-the-2439-port))
   is where that reason lives.
2. **The fork's refusals hold.** No sandbox or guardrail subsystem, nothing
   for telemetry or the official DeepSeek account and API, nothing that
   touches the Context Editor, nothing that is bloat for small local models
   on small projects.
3. **The unit is one PR** — its merge commit on upstream's first-parent
   chain — ported whole, in part, or not at all. "Porting a file" is how
   unapproved changes ride in (11.5, 11.8).
4. **A new file is taken at the state of the last commit that was actually
   ported**, never at upstream's head.
5. **A hunk byte-identical to upstream carries no marker**: a later merge
   must recognize it as upstream's own. **Any other change to an upstream
   file carries `fork(upstream-port):` and a FORK.md §2 row** — an adapted
   hunk, a trimmed one, a changed import, a test adjusted to the base's
   types (one comment at its first adjusted line). The test is mechanical
   (11.5).
6. **A package README is the fork's README plus the hunks of ported PRs
   only**, oldest first. Same for subsystem docs, `docs/architecture.md` and
   agent notes, which move only with the code they describe. Upstream's
   upgrade guides are not ported: they are keyed to releases the fork never
   shipped (one exception in 11.7).
7. **Generated files are never hand-merged**: catalogs, `*.i18n.yaml`,
   `tsconfig.base.json`, the lockfile, recorded sessions (§6, §8).
8. **The port is not done until the audit (11.5) is clean and the ledger is
   written.** The ledger is written from the audit, never from memory.

### 11.2 Survey

Read-only, from the repository root, on a clean tree.

```sh
git fetch upstream --tags
OLD=dsh-v0.2.2-alpha.2                        # the current base
NEW=dsh-v<candidate>                          # or upstream/master
git rev-list --count --first-parent "$OLD..$NEW"
git log --first-parent --format='%h %s' "$OLD..$NEW" > /tmp/upstream-prs.txt
```

Read `/tmp/upstream-prs.txt` top to bottom (newest first) and sort every
line into a tier, noting the packages each PR touches
(`git diff --name-only <sha>^1..<sha>`; a merge lists nothing without the
`^1`):

- **Tier 1 — fixes.** A bug with an effect a DSLRH user can see: a wrong
  result, a hang, a leak, a crash, a setting that does not stick.
- **Tier 2 — features that fit.** Something the fork's user gets value from
  and that stands on its own: a tool, a setting, a UI affordance.
- **Tier 3 — everything else.** Refactors, platform and product work the
  fork does not ship, anything behind rule 2.

Write the table to a file **and keep it** — it becomes the ledger's
"skipped" half:

```sh
printf '%s\t%s\t%s\n' <sha> <tier> <one-line reason> >> /tmp/tiers.tsv
```

**Decision 5 — the tiers.** The maintainer approves the tiers. Nothing
is applied before that.

### 11.3 Apply, one PR at a time

Work oldest first — the first-parent chain is already in dependency order —
and stage after every PR: `git apply --3way` implies `--index`, so the index
must match the working tree before the next one.

```sh
P=<sha>                                        # the PR's merge commit
git diff --name-only "$P^1..$P" > /tmp/pr-files.txt
git diff "$P^1..$P" -- <paths> | git apply --3way     # a merge commit
git format-patch -1 --stdout <sha> -- <paths> | git apply --3way   # a direct commit
git status --porcelain | grep -E '^(UU|AA|UD|DU|AU|UA|DD)'   # what to resolve by hand
git add -A
```

- **Never `format-patch` a merge commit**: it emits nothing usable. The
  diff against the first parent, `"$P^1..$P"`, is the PR.
- **Paths first, files second.** Start from the PR's whole file list, then
  drop what the fork does not have or does not want (rule 2): desktop, CUA,
  forge/worktrees, telemetry, the DeepSeek account. A path dropped here is a
  line in the ledger.
- **A conflict is one of five classes.** Resolve by class:

| Class | Recognize it by | Resolution |
|---|---|---|
| The base lacks something the hunk names | an import of a package or subpath that does not resolve; a type, helper or hook `tsc` cannot find; a React 19-only API | A base incompatibility (11.4). Adapt the smallest way, add `fork(upstream-port):`, add the FORK.md §2 row. If the adaptation would be a rewrite, drop the hunk and ledger it. |
| The hunk edits a feature the fork removed or never took | sandbox, PTC, context menus, the per-pane navigator, the Context process category, upstream's later refactors | Drop the hunk. If the rest of the PR depends on it, the PR is Tier 3 after all. |
| Upstream's later decision, not the fork's | `dsh-base` rows, preset rows (`fs-observation-policy` disabled, `applyPatch` stated per row) | Keep the fork's rows. |
| Generated or recorded | catalogs, `*.i18n.yaml`, lockfile, snapshots, expected files | Take upstream's side or leave it; regenerate and refresh at the end (§6, §8). |
| README, subsystem doc, agent note | | Rule 6: rebuild from the fork's version plus the ported PRs' hunks. A link to a note the fork lacks is either stripped or the note is ported — verbatim when it documents ported code, with a port note when it records a decision the fork did not take. |

- **Verify after every few PRs**, with the replay first (11.5, audit 3 — a
  `DIFF` file right after a PR was applied is that PR's hand-resolution;
  judge it while the conflict is fresh), then the gates that catch a broken
  adaptation earliest:

```sh
python3 /tmp/port-replay.py dsh-v<base> HEAD /tmp/ported-commits.txt      # once /tmp/changed.txt is written
pnpm exec tsx scripts/generate-typert.ts                              # after any Remote change
NODE_OPTIONS=--max-old-space-size=8192 pnpm exec tsc -b tsconfig.host.json    # the default heap dies
NODE_OPTIONS=--max-old-space-size=8192 pnpm exec tsc -b tsconfig.client.json
pnpm vitest run packages/<group>/<pkg> --reporter=dot                 # per package, never mixed
```

### 11.4 Base incompatibilities met so far

What upstream's newer code assumes and `0.2.2-alpha.2` does not have. Each
row is an adaptation that already exists in the tree, marked
`fork(upstream-port)`; a later port meets them again.

| Upstream assumes | This base | Adaptation |
|---|---|---|
| `brandString<T>(…)` in `attachment-local` | the helper exists; the package does not depend on `@deepseek-ai/dsh-brand` | the root's call-signature constructor `ImageVariantId(…)`; tests keep the constructors they already import |
| React 19 | React 18.3.1 | no React-19-only hooks or layout measurement; the dependent hunk is dropped (`fe394cc0b4`); the tab fold's observer update is not wrapped in `startTransition` |
| `@deepseek-ai/dsh-util-ripgrep` | no such package | the two helpers live in `api/workspace-files/src/ripgrep.ts` |
| `ui-context-menu` service | none | tool rows and the Files tab open targets directly |
| the composer panels positioned with CSS anchors (`2c990f0b14`) | not ported (CSS anchors themselves exist) | the dependent fix is dropped (`081affb313`) |
| the Context process category (`44ad857798`) | none | `thinkingTitle` without the all-Context case; context-injection rows not ported |
| `LlmRequestPurposeMap`, the answered-route projection | neither | `tokenMeter.answeredRoute(session)` |
| `McpToolLoader`, the MCP diagnostics module | neither | the session-expiry recovery's supervisor side is written against the base's; `sendAgain` is upstream's own |
| `CreateAgentOptions.meta.parentSource` | `meta.parentSession` | tests use the base field |
| `ModelsOperations.readCredential` | absent | hunks needing it are not ported |
| `StreamableHttpConfig.headers` optional | required | tests pass `headers: {}` |
| `QuoteSummary` in `ui-primitives` | absent | the quote preview is ported without its summary form |
| pi-ai 1.7's error-response `onResponse` reporting and 413 context-overflow detection (#9714) | pi-ai 1.3.0 with the fork patch; `onResponse` is not called on error responses and the 1.3 overflow table lacks the 413 case | dropped #9714 and ledgered it (2.4.68); its source and tests need the newer pi-ai |
| the later config-editor `add`/`remove`/`commit` refactor and `applyEntryPatches` (#9017) | this base's smaller profile-only `ConfigEditor` | dropped #9017 and ledgered it (2.4.68); porting the home-override target would be a rewrite |
| `dsh-commands/types`, `extractTextContent` | other paths or names | one-line import markers |
| `ImageVariantId` from `@deepseek-ai/dsh-attachment/types` | the subpath exists but re-exports only the `AttachmentId` type | imported from the package root |
| `util-time` beside `fs-patch` in the client bundler's `INLINE_SAFE` list | `util-time` is not on this base's list | `fs-patch` alone, with a marker |

The first run wrote five rows here that were wrong: `isStdioFdList`,
`quiescent()`, `brandString` as such, `IconUsersOutlineRegular` and a newer
pdf.js all exist on this base or arrive with the PR that names them, and
the "adaptations" built around them were replaced by the verbatim hunks at
review (11.8). Prove an absence before adding a row: `git grep -n <symbol>
dsh-v<base> -- packages` prints nothing, and the PR's own diff (`git diff
<sha>^1..<sha> -- <path>`) does not add it.

### 11.5 The audits

Six mechanical checks close a port. They find what a hand-kept list misses:
the first run's own list had lost three PRs and gained two unapproved riders,
and both were found here, not by reading diffs. The replay (audit 3) is the
one to run **while applying**, after every few PRs: at review it found five
adaptations written around symbols the base has, three hunks missing from a
PR ledgered as "whole" (one of them build-breaking), and four test files in
packages the port never touched that failed against the ported behaviour.
The others run once, at close out.

**Audit 1 — which upstream commits are in the tree.** Save this as
`/tmp/port-audit.py` and run it as its header says. It reverse-applies every
hunk of every first-parent commit since the base to three trees — the
working tree, the fork's `HEAD` before the port, and the base tag — and
prints the commits that brought in something new. (It is Python because the
job is three `git apply --check` per hunk; nothing in `scripts/` needs to
know about it.)

```python
#!/usr/bin/env python3
"""Port audit: which upstream commits does the working tree contain?

Usage, from the repository root, with the port staged or committed:
    { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u > /tmp/changed.txt
    python3 port-audit.py <fork-HEAD> dsh-v<base> upstream/master > /tmp/port-audit.txt

For every first-parent commit of <base>..<ref>, each hunk on a changed file is
tested three ways, always by reverse-applying the hunk:
  wt  to the working tree        hd  to <fork-HEAD>'s tree        b  to the base tag's tree
A hunk was BROUGHT by the port iff wt and not hd and not b.
Prints one line per commit that brought at least one hunk, then its files.
"""
import os, re, subprocess, sys

HEAD, BASE, REF = sys.argv[1:4]

def git(*args, stdin=None, env=None):
    return subprocess.run(['git', *args], input=stdin, capture_output=True, env=env)

def index_env(tree, path):
    env = dict(os.environ, GIT_INDEX_FILE=path)
    git('read-tree', tree, env=env)
    return env

E_HEAD = index_env(HEAD, '/tmp/port-audit-head.idx')
E_BASE = index_env(BASE, '/tmp/port-audit-base.idx')
changed = {l for l in open('/tmp/changed.txt').read().split('\n') if l}

def hunks(diff):
    """(path, patch) per hunk of a unified diff, restricted to the changed files."""
    lines, out, i = diff.split('\n'), [], 0
    while i < len(lines):
        if not lines[i].startswith('diff --git'):
            i += 1
            continue
        header, path = [lines[i]], None
        i += 1
        while i < len(lines) and not lines[i].startswith(('@@', 'diff --git')):
            header.append(lines[i])
            m = re.match(r'\+\+\+ b/(.*)', lines[i])
            if m:
                path = m.group(1)
            i += 1
        while i < len(lines) and lines[i].startswith('@@'):
            hunk = [lines[i]]
            i += 1
            while i < len(lines) and not lines[i].startswith(('@@', 'diff --git')):
                hunk.append(lines[i])
                i += 1
            if path in changed:
                out.append((path, '\n'.join(header + hunk) + '\n'))
    return out

def reverse_applies(patch, env=None):
    args = ['apply', '--check', '--reverse'] + (['--cached'] if env else [])
    return git(*args, stdin=patch.encode('utf8'), env=env).returncode == 0

commits = git('rev-list', '--first-parent', f'{BASE}..{REF}').stdout.decode().split()
for c in commits:
    diff = git('diff', f'{c}^1..{c}').stdout.decode('utf8', 'replace')
    brought = {}
    for path, patch in hunks(diff):
        if reverse_applies(patch) and not reverse_applies(patch, E_HEAD) and not reverse_applies(patch, E_BASE):
            brought[path] = brought.get(path, 0) + 1
    if not brought:
        continue
    subject = git('show', '-s', '--format=%s', c).stdout.decode('utf8', 'replace').strip()
    pr = re.search(r'Merge pull request #(\d+)', subject)
    print(f"{c[:10]} #{pr.group(1) if pr else '-'} {sum(brought.values())} hunks | {subject}")
    for path, k in sorted(brought.items()):
        print(f'    {k:>3}  {path}')
```

Read the output like this:

- Every commit listed must be in the tier table. **One that is not is a
  rider** — it came in through a three-way merge of overlapping lines or a
  file taken at a later state. Find how, then remove it or tier it
  (**Decision 5** again). In the first run this removed #8897 and one line
  of #9095.
- A commit of the tier table that is *not* listed was not ported after all,
  or was ported so differently that no hunk survives. Both are ledger lines.
- Ignore lines whose only files are `*.i18n.yaml` and `pnpm-lock.yaml`:
  generated text matches by coincidence.
- A revert or a release-line sync merge lists whatever its files contain;
  look at the files, not the subject. (#7734 is the sync through which
  #7754 reached upstream's master.)
- Expect `PART`-looking results on hand-resolved hunks: a hunk is reported
  only when its context matches exactly. A commit with most hunks present
  and a few missing in READMEs or tests that were adapted is ported.

**Audit 2 — every fork-added line is upstream's or marked.** For each
changed source file (not tests), take the lines the port added and drop
those found in any upstream version of that file — the base tag and every
first-parent commit since. What remains is fork-written text; its file must
contain `fork(`. The first run started with 13 unmarked files (adjusted
imports, a trimmed quote preview, a pdf.js callback, a lazy loop nobody
could account for — reverted to upstream's three lines) and ended with none.
The check itself, saved as `/tmp/port-audit-2.py` and run as its header
says:

```python
#!/usr/bin/env python3
"""Audit 2: fork-added lines that are not upstream text must sit in a marked file.
Usage, from the repository root, with /tmp/changed.txt as for audit 1:
    python3 port-audit-2.py <base-tag> upstream/master"""
import os, re, subprocess, sys
BASE, REF = sys.argv[1:3]
def git(*args):
    return subprocess.run(['git', *args], capture_output=True)
def norm(line):
    return re.sub(r'\s+', ' ', line.strip())
source = re.compile(r'\.(ts|tsx|css)$')
test = re.compile(r'(/tests?/|\.spec\.|\.e2e\.)')
for path in [l for l in open('/tmp/changed.txt').read().split('\n') if l]:
    if not source.search(path) or test.search(path) or not os.path.isfile(path):
        continue
    diff = git('diff', 'HEAD', '-U0', '--', path).stdout.decode('utf8', 'replace')
    added = [norm(l[1:]) for l in diff.split('\n') if l.startswith('+') and not l.startswith('+++')]
    added = [l for l in added if len(l) >= 12 and not l.startswith(('//', '/*', '*', '# '))]
    if not added:
        continue
    versions = [BASE] + git('log', '--first-parent', '--format=%H', f'{BASE}..{REF}', '--', path).stdout.decode().split()
    upstream = set()
    for v in versions:
        upstream.update(norm(l) for l in git('show', f'{v}:{path}').stdout.decode('utf8', 'replace').split('\n'))
    written = [l for l in added if l not in upstream]
    if written and 'fork(' not in open(path, encoding='utf8', errors='replace').read():
        print(f'UNMARKED {len(written)}/{len(added)} {path}')
        for line in written[:5]:
            print(f'    {line[:160]}')
```

Run it once as written and once with `'fork('` narrowed to
`'fork(upstream-port)'`. The second run prints files that carry an older
fork marker: judge each printed line — one where a fork hunk and a ported
hunk meet on the same line is expected; a cluster of ported lines under an
unrelated marker needs its own.

The script prints nothing when the port is clean: every changed source
file either carries a marker or adds only lines found in some upstream
version of that file. In the test-file form (drop the `test` filter) the
first run printed 23 unmarked files; all carry a marker now.

**Audit 3 — the replay: fork HEAD plus the ported diffs, against the working
tree.** Run it while applying, after every few PRs, and once more at close
out. For each changed file it replays the ported commits' own diffs on the
fork's HEAD text (`git merge-file`: ours = HEAD, base = `commit^1`, theirs =
`commit`) and compares the result with the working tree. A file that is not
`SAME` is one of three things, and the line says which:

- `DIFF` — the replay applied cleanly, so the file *could* have been
  upstream's text, but the working tree differs. Every line printed under it
  is a line the port dropped or rewrote by hand: either a ledgered adaptation
  (then it carries `fork(upstream-port):` and its FORK.md row) or a mistake.
  Before the review this list held 373 files, after it 52; among the 373 were
  a bundler entry without which the clean-HEAD build fails, a missing style
  block, a blank line `git apply` lost between two hunks, and five adaptations
  written around symbols the base has.
- `CONFLICT` — the fork's own hunk sits next to the ported one, so the replay
  cannot say what the file should be. Read these by hand against the fork's
  reason (its FORK.md row's *Why*), and cover them with audits 5 and 6.
- `UNTOUCHED` — changed in the working tree, but no ported commit touches it:
  fork-written work (expected for the Files tab search, `tokenMeter.answeredRoute`
  and the fork's own documents), or a hunk applied from a commit that is not
  in the list — which is a rider.

Save it as `/tmp/port-replay.py`. The commit list is the ledger's `sha` column,
one per line; the script orders them itself along upstream's first-parent
chain, so they can be pasted in any order.

```python
#!/usr/bin/env python3
"""Port replay: fork HEAD + the ported commits' diffs, against the working tree.

Usage, from the repository root, with the port staged or committed:
    { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u > /tmp/changed.txt
    python3 port-replay.py <base-tag> HEAD <ported-commits.txt> > /tmp/port-replay.txt

<ported-commits.txt> holds one commit per line (# comments allowed), in any order: the PRs of the
ledger that were applied. The script orders them along upstream's first-parent chain and, for every
changed file, replays the commits that touch it with `git merge-file` (ours = the fork's HEAD text
or the previous replay, base = commit^1, theirs = commit). A file upstream added starts at its
state in the first ported commit.
Prints one line per file, then the lines that differ:
    SAME       the working tree is exactly HEAD + the ported diffs
    CONFLICT   a replayed commit conflicted: the fork's own hunk sits next to the ported one
    DIFF       the replay is clean but the working tree differs: a dropped hunk or an adaptation
    UNTOUCHED  no ported commit touches the file (fork-written, or a hunk never applied)
    NOTPORTED  a ported commit touches the file but the fork left it alone (counted only)
With a fourth argument, a path, it prints that file's replayed text instead (exit 1 on a
conflict) — the text to replace a hand-resolved file with, after reading the diff:
    python3 port-replay.py <base-tag> HEAD <ported-commits.txt> <path> > /tmp/replayed
"""
import os, subprocess, sys, tempfile

BASE, FORK_HEAD, LIST, *rest = sys.argv[1:]
ONE = rest[0] if rest else None

def git(*args):
    return subprocess.run(['git', *args], capture_output=True).stdout.decode('utf8', 'replace')

def show(rev, path):
    r = subprocess.run(['git', 'show', f'{rev}:{path}'], capture_output=True)
    return r.stdout.decode('utf8', 'replace') if r.returncode == 0 else None

# Order the ported commits oldest first along upstream's first-parent chain.
chain = [c for c in git('rev-list', '--first-parent', f'{BASE}..upstream/master').split('\n') if c]
position = {c: i for i, c in enumerate(chain)}
dates = sorted((int(l.split()[0]), l.split()[1]) for l in git('log', '--first-parent', '--format=%ct %H', f'{BASE}..upstream/master').split('\n') if l)
def order(commit):
    full = git('rev-parse', commit).strip()
    if full in position:
        return position[full]
    # A release-line commit that reached master through a sync merge: place it by committer date.
    ct = int(git('show', '-s', '--format=%ct', full).strip())
    later = next((h for d, h in dates if d > ct), chain[0])  # the oldest chain commit made after it
    return position[later] + 0.5
commits = sorted((l.strip() for l in open(LIST).read().split('\n') if l.strip() and not l.startswith('#')), key=lambda c: -order(c))

changed = set(l for l in git('diff', '--name-only', FORK_HEAD).split('\n') if l)
changed |= set(l for l in git('ls-files', '--others', '--exclude-standard').split('\n') if l)
touching = {}
for c in commits:
    for p in git('diff', '--name-only', f'{c}^1..{c}').split('\n'):
        if p:
            touching.setdefault(p, []).append(c)

SKIP = ('.i18n.yaml', 'pnpm-lock.yaml')
def replay(path, tmp):
    """(text, conflicting hunks) of fork HEAD plus every ported commit's diff on `path`."""
    current = show(FORK_HEAD, path)
    conflicts = 0
    for i, c in enumerate(touching.get(path, [])):
        theirs = show(c, path)
        if theirs is None:
            continue  # the commit deletes the file; not a case a port produces
        if current is None:
            current = theirs  # upstream added the file: its state at the first ported commit
            continue
        parts = [os.path.join(tmp, f'{i}-{name}') for name in ('ours', 'base', 'theirs')]
        for part, text in zip(parts, (current, show(f'{c}^1', path) or '', theirs)):
            with open(part, 'w', encoding='utf8') as handle:
                handle.write(text)
        result = subprocess.run(['git', 'merge-file', '-p', *parts], capture_output=True)
        conflicts += result.returncode
        current = result.stdout.decode('utf8', 'replace')
    return current, conflicts

tmp = tempfile.mkdtemp(prefix='replay-')
if ONE is not None:
    if ONE not in touching:
        sys.exit(f'port-replay: no ported commit touches {ONE}')
    text, conflicts = replay(ONE, tmp)
    if conflicts:
        sys.exit(f'port-replay: {ONE} conflicts in the replay ({conflicts} hunk(s))')
    sys.stdout.write(text)
    sys.exit(0)

counts = dict.fromkeys(('SAME', 'CONFLICT', 'DIFF', 'UNTOUCHED', 'NOTPORTED'), 0)
out = []
for path in sorted(set(touching) | changed):
    if not os.path.isfile(path) or path.endswith(SKIP):
        continue
    if path not in touching:
        counts['UNTOUCHED'] += 1
        out.append(f'UNTOUCHED  {path}')
        continue
    if path not in changed:
        counts['NOTPORTED'] += 1
        continue
    cur, conflicts = replay(path, tmp)
    names = ' '.join(c[:10] for c in touching[path])
    if conflicts:
        counts['CONFLICT'] += 1
        out.append(f'CONFLICT   {path}  ({conflicts} conflicting hunk(s); commits: {names})')
        continue
    replayed = os.path.join(tmp, 'replayed')
    with open(replayed, 'w', encoding='utf8') as handle:
        handle.write(cur)
    if open(path, encoding='utf8', errors='replace').read() == cur:
        counts['SAME'] += 1
        out.append(f'SAME       {path}')
    else:
        counts['DIFF'] += 1
        out.append(f'DIFF       {path}  (commits: {names})')
        for line in git('diff', '--no-index', '-U1', replayed, path).split('\n')[4:]:  # past the four header lines
            if line.startswith(('+', '-', '@@')):
                out.append('           ' + line[:230])

print('\n'.join(out))
print('SUMMARY ' + '  '.join(f'{k}={v}' for k, v in counts.items()), file=sys.stderr)
```

When a `DIFF` file should be upstream's text after all, print its replay with
the fourth argument and copy it over the hand-resolved file — after reading
`diff <path> /tmp/replayed`. The first run replaced eleven test files this
way (among them the `/proc` probe and pdf text-layer specs, adapted for
helpers that exist, and a `convert.spec.ts` whose "re-wrap to this base's line
width" had dropped a case and weakened an assertion).

**Audit 4 — every hunk of every ported PR is in the tree or in the ledger.**
For each ported commit, list the files it touched that the working tree left
alone. Files the fork does not have, docs, snapshots and generated files are
skipped; what remains is either a path the ledger says was dropped, or a hunk
that was never applied. Save it as `/tmp/port-complete.py`; its arguments
are the base tag and the commit list, and it reads `/tmp/changed.txt`:

```python
#!/usr/bin/env python3
"""For each ported commit, oldest first: the files it touched that the working tree left alone.
Usage, from the repository root (with /tmp/changed.txt as for the replay):
    python3 port-complete.py <base-tag> <ported-commits.txt>"""
import re, subprocess, sys

BASE, LIST = sys.argv[1:3]

def git(*args):
    return subprocess.run(['git', *args], capture_output=True, text=True).stdout

changed = set(l.strip() for l in open('/tmp/changed.txt') if l.strip())
chain = [c for c in git('rev-list', '--first-parent', f'{BASE}..upstream/master').split('\n') if c]
position = {c: i for i, c in enumerate(chain)}
commits = [l.strip() for l in open(LIST).read().split('\n') if l.strip() and not l.startswith('#')]
# Docs, recordings and generated files are rebuilt, not applied; everything else counts.
skip = re.compile(r'(^snapshots/|\.i18n\.yaml$|^pnpm-lock\.yaml$|README|\.expected\.|/expected/|^docs/|^apps/|\.md$|\.json$|\.yml$|\.yaml$|\.snap$)')
for commit in sorted(commits, key=lambda c: position.get(git('rev-parse', c).strip(), 10**9), reverse=True):
    files = [line for line in git('diff', '--name-only', f'{commit}^1..{commit}').split('\n') if line]
    gaps = [file for file in files if file not in changed and not skip.search(file)]
    if gaps:
        print(f"{commit[:10]} {git('show', '-s', '--format=%s', commit).strip()[:70]}")
        for file in gaps:
            print(f'        - {file}')
```

The first run's report held the test hunks of #7754 in four experimental
packages the port never touched: their old assertions fail against the ported
behaviour, and no per-package sweep would have run them, because the sweep
covers touched packages. Ported behaviour reaches every consumer of a changed
module; take a PR's test hunks even where its feature is not shipped.

**Audit 5 — no fork hunk was lost.** Every line the fork itself added since
the base must still be in the working tree. What prints is the lines the port
rewrote: read each and confirm the fork's reason survives (the first run
printed the quota-reset argument and the `ProviderEditor` disclosure, each
kept on a line extended with a ported name). Generated catalogs and
line-numbered docs print in bulk; skip them. Save as `/tmp/fork-survival.py`:

```python
#!/usr/bin/env python3
"""Audit 5: fork hunk survival. Every line the fork added relative to the base tag (base -> fork HEAD)
must still be present in the working tree, unless the port deliberately rewrote it.

Usage, from the repository root:
    { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | sort -u > /tmp/changed.txt
    python3 /tmp/audit/fork-survival.py <base-tag> HEAD > /tmp/audit/fork-survival.txt

Prints, per changed file that the fork also changed since the base, the fork-added lines the working
tree no longer contains (normalised whitespace, lines of >= 8 characters, comments included).
"""
import subprocess, sys, re, os

BASE, FORK_HEAD = sys.argv[1:3]

def git(*args):
    return subprocess.run(['git', *args], capture_output=True).stdout.decode('utf8', 'replace')

def norm(line):
    return re.sub(r'\s+', ' ', line.strip())

def added_lines(rev_from, rev_to, path):
    diff = git('diff', '-U0', rev_from, rev_to, '--', path)
    return [norm(l[1:]) for l in diff.split('\n') if l.startswith('+') and not l.startswith('+++')]

changed = [l for l in open('/tmp/changed.txt').read().split('\n') if l]
fork_changed = set(l for l in git('diff', '--name-only', BASE, FORK_HEAD).split('\n') if l)
SKIP = ('.i18n.yaml', 'pnpm-lock.yaml', '.json', '.jsonl', '.snap', '.yaml')
total_missing = 0
files = 0
for path in changed:
    if path not in fork_changed or path.endswith(SKIP) or not os.path.isfile(path):
        continue
    added = [l for l in added_lines(BASE, FORK_HEAD, path) if len(l) >= 8]
    if not added:
        continue
    wt = set(norm(l) for l in open(path, encoding='utf8', errors='replace').read().split('\n'))
    missing = [l for l in added if l not in wt]
    if missing:
        files += 1
        total_missing += len(missing)
        print(f'MISSING {len(missing)}/{len(added)}  {path}')
        for l in missing[:12]:
            print(f'    {l[:170]}')
        if len(missing) > 12:
            print(f'    ... {len(missing) - 12} more')
print(f'-- {files} file(s), {total_missing} fork-added line(s) no longer in the working tree', file=sys.stderr)
```

**Audit 6 — hand-written lines where the replay could not judge.** For every
changed file a ported commit touches, a working-tree line that is in neither
the fork's HEAD nor upstream's text at the last ported commit was written by
hand during the port. The `UNMARKED` files are the finding: a trimmed hunk
needs its marker (the first run: an observer update unwrapped for React 18,
an import list without its rider, a checkpoint assertion on the base's session
API — three files that audits 1 and 2 pass, because they add no line that is
not upstream's). A later upstream commit that rewrote the same code makes its
lines print too; check them with `git show <commit>:<path>` before acting.
Save as `/tmp/hand-written.py` (add `-v` to print the lines):

```python
#!/usr/bin/env python3
"""Audit 6: hand-written lines. For every changed file that a ported commit touches, a line of the
working tree that is in neither the fork's HEAD version nor upstream's version at the last ported
commit that touches the file was written by hand during the port (a merge of both sides, an
adaptation, or a mistake). Prints them per file.

Usage, from the repository root (needs /tmp/changed.txt and the ported-commit list):
    python3 /tmp/audit/hand-written.py <fork-HEAD> /tmp/audit/ported-commits.txt > /tmp/audit/hand-written.txt
"""
import subprocess, sys, re, os

FORK_HEAD, LIST = sys.argv[1:3]

def git(*args):
    return subprocess.run(['git', *args], capture_output=True).stdout.decode('utf8', 'replace')

def norm(line):
    return re.sub(r'\s+', ' ', line.strip())

def lines(text):
    return set(norm(l) for l in text.split('\n'))

def show(rev, path):
    r = git('show', f'{rev}:{path}')
    return r if r or subprocess.run(['git', 'cat-file', '-e', f'{rev}:{path}'], capture_output=True).returncode == 0 else None

commits = [l.strip() for l in open(LIST).read().split('\n') if l.strip() and not l.startswith('#')]
changed = [l for l in open('/tmp/changed.txt').read().split('\n') if l]
SKIP = ('.i18n.yaml', 'pnpm-lock.yaml')
last = {}
for c in commits:
    for p in git('diff', '--name-only', f'{c}^1..{c}').split('\n'):
        if p:
            last[p] = c  # commits are oldest first, so the last assignment is the newest
total = 0
files = 0
for path in changed:
    if path not in last or path.endswith(SKIP) or not os.path.isfile(path):
        continue
    theirs = show(last[path], path)
    ours = show(FORK_HEAD, path)
    wt = open(path, encoding='utf8', errors='replace').read()
    if theirs is None:
        continue
    written = [l for l in lines(wt) - lines(theirs) - (lines(ours) if ours is not None else set()) if len(l) >= 8]
    if not written:
        continue
    files += 1
    total += len(written)
    marked = 'fork(' in wt
    print(f'{"MARKED  " if marked else "UNMARKED"} {len(written):>3}  {path}   [last ported: {last[path][:10]}]')
    if '-v' in sys.argv:
        for l in sorted(written)[:40]:
            print(f'        {l[:200]}')
print(f'-- {files} file(s), {total} hand-written line(s)', file=sys.stderr)
```

### 11.6 Close out

1. The audits (11.5), in this order: 3 (the replay — a `DIFF` line that is
   neither marked nor ledgered is a mistake), 4 (per-PR completeness — a
   test file a ported commit touched must be applied or ledgered), 1, 2, and
   5 and 6 over the files the replay reported as `CONFLICT`. The ledger
   below is written from their output, never from memory.
2. Markers and inventory: every `fork(upstream-port)` hunk has its FORK.md
   §2 row; a new upstream-origin package has a §1 row (`fs-patch`).
3. READMEs and docs rebuilt per rule 6; `docs/dslrh/` updated for every
   user-visible change (the model surface, processes, settings); the
   marker rule in AGENTS.md and FORK.md read correctly for ports.
4. Regeneration and gates, in this order:
   - Take each ported PR's `scripts/` hunks too (type-link exemptions,
     README-gate contracts, catalog-generator mounts and notes), and
     record any new persisted union member via `persistence-changes --record`
     followed by `verify-persistence-formats --write`.
   - A ported PR that changes a tool's description regenerates the tool
     catalog: `pnpm run gen-tool-catalog` writes `docs/tool-catalog.md`,
     `docs/tool-catalog.zh.md` is translated by hand (its `json` blocks
     equal the English ones byte for byte), and the changed section is
     re-recorded with `pnpm run verify-translation-pairing --write
     docs/tool-catalog.md`. That last step follows every regeneration of a
     paired document: the pairing gate names the document and the section,
     and `--write <that document>` is the whole fix.
   - `pnpm run doc-sync` (pairing records, catalogs, translation manifest,
     repository-reference check — commit hashes belong only in §11, not in
     source comments or other docs), `hygiene`, `lint`, `typecheck`.
   - The per-package suites of every touched package (plus any in-repo
     consumer of changed types), then the recorded sessions, before the
     commit so that what the refresh rewrites travels in it:
     `DSH_SNAPSHOT=refresh`, then a plain `test:snapshot` and
     `test:expected`. A red in a touched package is a regression until a
     run of the same spec at the fork's HEAD says otherwise (11.8,
     "Baseline a red"). The refresh needs two passes and its diff needs
     reading when the port adds a tool (11.8, "Refresh twice, and read
     the diff by category").
5. Version: `dshFork.version`, `bundle/VERSION.txt`, `bundle/README.md`.
6. Commit with the fork identity, then the clean-HEAD build and the leak
   sweep (§8, §10). `publint` reads each package's built `lib/index.js`, so
   a package the port added fails it until that build has run; re-run
   `hygiene` at the clean HEAD. The gates run the two recorded-session
   suites in `lib` mode (`DSH_EXAMPLE_MODE=lib` — the snapshot suite then
   also takes the five `apps/web/tests` scenarios, which need the build):
   run both that way once more after it. An output that changes only then
   goes in a follow-up commit, and a release is built from that one. No
   release without the maintainer's word.

### 11.7 Ledger of the 2.4.39 port

Upstream head `841f76d3c5` (`dsh-v0.2.3-alpha.3`). `sha` is the PR's merge
commit on upstream's first-parent chain. **Whole** means every hunk on a
file the fork has is byte-identical to upstream; **adapted** hunks carry
`fork(upstream-port):` and a FORK.md §2 row. Tests travel with their code.
The survey's tier table was not kept as a file, so the skipped half below
names categories and the PRs a later survey is most likely to meet again
rather than every one of the other 600-odd commits.

**Model surface and request pipeline**

| PR — `sha` | What came in | State |
|---|---|---|
| #6747 `92e8a6f604` | `apply_patch`: the `fs-patch` library, `patchText`/`deleteFile`/`moveFile` and `fs/delete-intent` with the local, sandbox and SSH providers, the `tool-fs` tool, observation-policy and Review capture | whole, minus upstream's preset rows (the fork keeps `fs-observation-policy` mounted); #7559's later tool-description wording, which drops the read-before-write sentence, is not taken for the same reason |
| #7714 `e74ab10d10` | `apply_patch` rows in the tool UI | whole (the review restored its hover styles, the `fs-patch` entry in the client bundler's `INLINE_SAFE` list and the tool-description wording with its spec); `ui-tool` rows adapted (no context menu) |
| #8994 `7c6e48035c` | an unset `applyPatch` follows `edit` | whole; #7559 `847c738e1f`'s wording lives in the adapted apply-patch note; its sentence names the `cordis` preset, so the three tool-catalog rows #7550 `d51d623bfc` had added to `rescope-vendor.ts`'s `GENERIC_SKIPS` came with it, verbatim |
| #8085 `2c37d513ed` | concurrency-safe `glob`, `grep`, `job_list`, `schedule_list`, `list_agents`, `list_subagent_models` | whole |
| #7606 `f77e9a2757`, #9396 `1cb8a494dc` | a malformed tool call is a retryable `INVALID_TOOL_ARGUMENTS`; adapter exceptions surfaced | whole; `continuation.ts` adapted |
| #9195 `3a0d5f0d0b` | `restartCountAfter`: successful waits do not feed the repeat reminders | whole; carries #8641 `ed203fb7dc`'s "nested executions neither count nor reset" on a line both PRs touch |
| #7358 `2cee373847` | **Continue generating** | whole; `ProviderEditor.tsx` adapted |
| #7853 `f1b3487a51` | a prompt retry after input acceptance no longer duplicates | whole |
| #9145 `da3ba0f245` | inbox claims: a prompt whose turn fails before its step starts returns to the head of the queue | whole. Three of its expectations do not hold on this base and carry markers: a strict-variable failure opens the step first (upstream renders the static prompt sections before the step since #6941), and a child without a model route now parks its prompt instead of losing it (upstream rejects a routeless Activation since #9006) — `agent-loop/tests/loop.spec.ts` keeps the base's outcome for the first, two routeless tests in `subagent/tests/continuation.spec.ts` unpark it for the others |
| #6958 `012a7a2e4a` | DeepSeek deferred tools | source and `llm-deepseek` tests whole, inert on the fork's local routes; the `session-snapshot` suite change not taken (it serves upstream's deferred-tools recordings) |
| #7010 `7be4511492` | the per-provider **Retry policy** editor | whole |
| #8183 `cc215d9e82` | error codes read a leading HTTP status first | whole |
| #7583 `1e0ca162d9` | stale thinking omitted when the request prefix changed | whole; imports adjusted |
| #8716 `139c84202d` | request-image byte limits (`maxImageBytes` hard, `imageTargetBytes` preferred), resize ladder | whole; the `attachment-local` import adjusted (11.4); the `llm-deepseek-account` test rename came with it. Its one line in `tool-fs/src/read-image.ts` is not applicable: the function it edits comes from the unported refactor `11a5bf8a55` |
| #8373 `ff825c2c7b` | compaction summarizes on the model that last answered | adapted: `tokenMeter.answeredRoute` |
| #8643 `b1e7c58953` | read and glob meta text no longer retains the input string | whole |

**Host**

| PR — `sha` | What came in | State |
|---|---|---|
| #7365 `2d463af8d2` | the `workspaceFiles.search` Remote with its `search.*` budgets | endpoint and tests whole, at #7365's own state; the ripgrep helpers in-package |
| #8938 `1973f61547` | Streamable HTTP MCP session-expiry recovery | the supervisor side adapted against the base's (`McpSessionRefused` a plain `Error`); the tool side, `sendAgain` with its bounded wait, verbatim; tests fork-written (`session-expiry.spec.ts`, two cases) instead of upstream's fixture suite, which needs the diagnostics module |
| #7601 `3f0b2baa49` | the Linux process-group probe rechecks a known member instead of rescanning `/proc` | whole (the first run's `isLiveMember` adaptation was replaced at review: `quiescent()` is in the file) |
| #6746 `ad3ca91623` | child-owned stdio pipes clear `O_NONBLOCK` (`/proc` + stdio) | the `subprocess-local` part only |
| #9173 `70eff03284` | a git command of the changed-files snapshot gives up after 3 s | whole, with `2b1d214907`'s README correction |
| #7754 `eb1713f856` (via sync `e4ac64c9c7`) | released projection units stay in checkpoints (blank session after restart) | whole, with its note, its guide (the one upgrade guide ported, filed under the fork's own base version) and its tests in the experimental packages the fork does not ship |

**Client**

| PR — `sha` | What came in | State |
|---|---|---|
| #8125 `fce3880969`, #8415 `f6f800c8b9` | copy falls back to `execCommand` when the async API is refused; focus restored | whole |
| #9328 `4c6f538edc` | quote previews mount without layout reads; the header folds View tabs from `ResizeObserver` | `ConversationSession.tsx` adapted for React 18; `QuotePreview` without `QuoteSummary`; the rest whole, tests included |
| #8858 `40c607086c` | conversation width controls | partial: the end-reserve half dropped (`SidebarRight`, `SessionPanel` and `ConversationRoot` styles, their tests and the benchmarks), so the width properties stay on the parent element the fork's CSS reads; the observer reads `borderBoxSize` as upstream does |
| #9346 `0dfd6191d8` | composer resize handling stays out of `ResizeObserver` loops | whole |
| #9071 `f64af1654d` | a running step group's header names its completed work | adapted (no Context category) |
| #8359 `69ebdc8446` | ArrowUp/ArrowDown prompt recall in the composer | whole; imports adjusted |
| #8450 `ba7563301c` | draft attachments survive a session switch | whole |
| #7537 `d27dc27538` | the conversation window is rebuilt after a failed incremental flush | whole |
| #7532 `984c0f62b6` | assistant visibility cached | whole |
| #8791 `99e2d584e5` | long histories stop restyling the whole document | one of three hunks (`AssistantMarkdown.module.css`) |
| #7527 `fdd9f9f6d8` | Load earlier keeps working when a prepended page hides the system prompt | whole |
| #7529 `568f93e617`, #7837 `b56220bd3a` | text preview reading position; detached PDF text layers | whole (the bundled pdf.js is the same 6.3.289 upstream wrote against) |
| #7518 `9e52bf1009` | client modules indexed by Loader entry name (with `8b1e5e7d88`, flush enumeration failures contained) | whole |
| #7451 `68132b9a6a` | fewer allocations in `values` | whole |

**Files tab search (no upstream sha).** Upstream's search field belongs to
its per-pane navigator rewrite (#6759 `821043d6bf`), which the fork did not
take; the fork's field is written against the base's tab-keyed tree and
drives the ported endpoint (FORK.md §2).

**Skipped, with the reason**

| Item | Reason |
|---|---|
| #8897 `6cceb00ce3` — browse directory links that resolve outside the workspace | Not tiered. It rode in with the search endpoint during the first run (a file taken past its last ported commit) and was removed when audit 1 found it. The Files tab keeps refusing such a link, as in 2.4.38 |
| #9095 `706184f936` — surface error reasons | Not tiered; one line had ridden along in `search.ts` and was reverted. Re-tier at the next survey: it is a fix |
| `066f615cdf` — subagent delegation and team UI | Not tiered; one import name rode in with `TurnTriggerNodeView.tsx` and was removed at review |
| `a7a17d687c` — report a refused save at the field that caused it | Not tiered; it postdates #7010 and reworks the models editor. None of it is in the tree (the replay audit checked `showFailure`: #7010's own, removed again by this commit) |
| `11a5bf8a55` — `read_image` failure-detail refactor | Not tiered; #8716's one line in it is not applicable |
| #7550 `d51d623bfc` — DeepSeek account | Rule 2. Only its three `GENERIC_SKIPS` rows in `scripts/rescope-vendor.ts` came, verbatim, as a dependency of #8994's sentence |
| `081affb313` — composer stat panels stay anchored | needs the CSS-anchor refactor `2c990f0b14` |
| `fe394cc0b4` — composer resize out of `ResizeObserver` loops, second hunk | React 19 only |
| `7c30b2b75e` — Files body CSS | the per-pane navigator it restyles is absent |
| #7830 `917aab8204` (`44ad857798`) — context injections as tool-call rows | needs the Context process category |
| #3221 `88e9fa20cd` — `todo-update-reminder` | a second reminder plugin; not wanted |
| `d687acbe4f` — preview plan and compaction content independently | not ported in the survey; its reason was not written down (11.8) |
| Upstream's upgrade guides under `docs/upgrade-guide/<upstream-version>/` | keyed to releases the fork never shipped |
| The decision to ship `fs-observation-policy` disabled (`2026-10-29-shipped-fs-mutation-defaults`, `2026-11-23-apply-patch-follows-edit`) | the fork keeps the policy mounted; only the derived `applyPatch` default was taken, and the apply-patch note says so |
| Scoped tool registries #8882, export/brand splits #8214, the tool-error consolidation (#7966, #8006, #8057, #8168, #8361) | refactors whose benefit the fork cannot see; every one rewrites hundreds of hunks |
| React 19 #9217, the per-pane navigator #6759, context menus #6951, composer prefill #7423/#7609 | client rewrites that other ports depend on; each dropped dependent hunk above traces to one of them |
| DeepSeek account and auth (#8521, #7550), recommendations #8647, Gemini protocol #7979, the session workspace root #7817/#7820 | rule 2, or a feature the fork's users do not reach |
| #9006 `43aa93ed54` — subagent model choices persisted outside descriptors | Not tiered. On this base a routeless parent can still start an Activation; two of the base's routeless tests, which this PR deleted, are adapted to #9145's parked prompt |
| `101f26de4e` — #6941, the section API's incremental system instructions | Not tiered. It moves the static prompt's rendering out of the step, which is why one of #9145's test expectations differs here |
| Desktop, CUA, forge/worktree, frame-forwarded office preview, timeline, PTC runner | not shipped by the fork |

### 11.8 What the first run taught

- **Keep the tier table.** It was kept in conversation only; the skipped
  half of the ledger above is reconstructed from the audit and is poorer
  for it.
- **A file taken at upstream's head brings its whole later history.** That
  is how #8897 and #9095 arrived. Rule 4 and audit 1 exist because of it.
- **A README taken from a later upstream state describes unported code.**
  Twelve package READMEs did (deferred-tools and upload-retry knobs,
  `LlmRequestPurposeMap`, `compactionAnsweredRoute`, context menus,
  CSS-anchored panels, the navigator) and were rebuilt; three more carried
  text upstream had corrected later. Rule 6.
- **`git diff-tree` prints nothing for a merge** without a parent flag, and
  `git format-patch` on a merge emits nothing usable. Always
  `git diff <merge>^1..<merge>`.
- **A plain reverse-apply audit lies in both directions**: lockfile and
  pairing-hash hunks match by coincidence, a revert matches any tree in its
  original state, a release-line sync matches the base. That is why audit 1
  tests three trees.
- **Overlapping lines carry a neighbour.** #9195 brought #8641's line and
  #7601 brought its own second commit's refinement (restored by hand). After
  a conflict on a line two PRs touch, compare the result with upstream's
  final text.
- **A port can break an in-repo consumer the survey never listed**: the
  image-limit rename left `llm-deepseek-account`'s test on the old field
  name. Run the suites of packages that *import* the changed types, not
  only of the packages that changed.
- **A port also changes what the generators and gate scripts know.**
  Skipping a PR's `scripts/` hunks broke `doc-sync` in three places:
  #7365's `TYPE_LINK_EXEMPTIONS` lines in `gen-cordis-catalog.ts`,
  #7358's removed `'none'` contract in
  `verify-package-readme-model-experience.ts`, and #8994's generator mount
  and note in `gen-tool-catalog.ts`. Adding the Files-tab search entry
  pushed `ui-sidebar-files` one line over `MAX_ENTRY_LINES` (123 → 124) in
  `gen-client-catalog.ts`; adding the `retry` control-input source needed
  a `persistence-changes` record and a `verify-persistence-formats --write`
  refresh; and the repository-references gate rejects commit hashes
  anywhere outside §11 (which is why §11 itself carries an explicit
  exemption in `verify-repository-references.ts`, and source comments cite
  PR numbers instead). Run `doc-sync` before calling a port applied.
- **The per-package suite is the only test that counts.** The first run
  also turned up two assertions already red before the port:
  `subprocess-local`'s `tests/local.spec.ts` (red since 2.4.27 — the
  handle publishes its pid, the baseline test said it must not) and
  `session-controller`'s `tests/transport.client.spec.ts` (red since the
  context-editor's assistant-sources change — an invalid-input table still
  listed `'assistant sources'`). Both are fixed with markers and FORK.md
  notes. The sweep of every touched package then found nine more reds;
  see "Baseline a red" below for which were the port's.
- **Prove the base lacks a symbol before adapting around it.** Five rows of
  the first 11.4 were wrong: `isStdioFdList` arrives in the PR that names it
  (#6746), `quiescent()` has been in its file since before the base (#7601),
  `brandString` exists (the package just did not depend on it), the
  "missing" icon was exported all along (#7358's import list), and the
  bundled pdf.js is the version #7837 was written against. Each wrong row
  had become an adaptation with a marker and a FORK.md row explaining a gap
  nobody had; lint was what exposed them. `git grep -n <symbol> dsh-v<base>
  -- packages` and the PR's own diff decide.
- **A rider can be one name in an import list.** `IconUsersOutlineRegular`
  reached `TurnTriggerNodeView.tsx` in #7358's hunk context and belonged to
  `066f615cdf`. Audit 1 cannot see a name that is imported and never used;
  the replay (audit 3) shows the file as `CONFLICT`, audit 6 as a
  hand-written line.
- **Replay each PR right after applying it.** At review the replay held 373
  `DIFF` files; among them a PR ledgered "whole" without three of its hunks
  — one of them the bundler entry without which the clean-HEAD build fails
  — and a blank line `git apply` had lost between two hunks. A
  hand-resolved conflict is cheapest to judge while it is fresh.
- **Port tests like source: replace, do not re-wrap.** "Re-wrapped to this
  base's line width" had dropped a case and weakened an assertion in
  `convert.spec.ts`; five other specs were adapted for helpers that exist.
  Where the fork never edited a test file, upstream's version of it is the
  port (`port-replay.py … <path>` prints it).
- **Ported behaviour reaches packages the port never touched.** #7754's
  change to checkpoints failed four specs in experimental packages the fork
  does not ship, and the sweep covers touched packages only. Audit 4 finds
  them: take a PR's test hunks even where its feature is not shipped.
- **A ported test can rest on an unported PR.** Three of #9145's expectations
  fail on this base: upstream renders the prompt before the step since
  #6941, and rejects a routeless Activation since #9006. When a ported test
  fails, trace the event order, find the commit that changed the premise
  (`git log -S'<test title>' <base>..<head> -- <spec>`), and adapt that one
  test with a marker naming the PR — the source stays verbatim.
- **Baseline a red before calling it a regression.** A throwaway worktree
  runs the same spec at the fork's HEAD:
  `git worktree add --detach /tmp/dsh-head HEAD`, link `node_modules` (the
  root's and each package's), `pnpm vitest run <spec>` there, then
  `git worktree remove --force /tmp/dsh-head`. Of the sweep's twelve reds,
  three were the port's (the #9145 expectations); the five `liveshare` and
  four `workflow-ptc` failures are identical at HEAD and are recorded, not
  fixed.
- **A timeout hides its error.** Vitest's diff printer fails on a Cordis
  Context (`cannot get property "$$typeof" without inject`) and shows that
  instead of the assertion; `--testTimeout=40000` lets the real one surface.
  To see where a hang sits, log steps to a file from the code under test —
  `console` output from a forked worker is not always reported.
- **`tsc` needs 8 GB** on this graph; the summary that hands work to the
  next session loses PR numbers — hence rule 8.
- **Refresh twice, and read the diff by category.** A port that adds a
  tool or touches the system prompt rewrites nearly every recorded
  scenario. The tool-schema and system-prompt sidecars are owned by one
  scenario (`systemPromptSource` / `toolSchemasSource` in the sharing
  scenario's `snapshot.yml`) and read by every scenario of its header
  class, so the first `DSH_SNAPSHOT=refresh` fails each sharing scenario
  that runs before its owner has rewritten the sidecar — 75 this time,
  all on the header's tool list; the second pass leaves only the owners
  that cannot run on this machine. Two owners cannot rewrite their own:
  `apps/web/tests/subagent-fork-schedule` pins
  its own and its refresh block rewrites only the session fixtures, and
  `persistent-pwsh-tool-turn` is `platform: pwsh`, one of the skips on a
  Linux machine. Write those from a scenario that does run — a temporary
  write in the test of the actual tool schemas and prompt, reverted the
  same way it came (`git checkout -- <file>`, then `git diff --quiet` on
  it) — and compare against the old sidecar first, so that the difference
  is the port's and nothing else. Then classify every changed `*.jsonl`
  by the leaf paths that differ. What stays is the port's: the new tool
  in the header tool lists, `INVALID_TOOL_ARGUMENTS` in the retry
  `policyKey`, the reminder events #9195 removes, and — under #8085 —
  `call A, call B, result A, result B` where two read-only calls used to
  run one after the other. What goes back is the refresh's own churn:
  wall-clock values and stream deltas in `writer.expected.jsonl`, and the
  killed job's settlement landing on either side of a step boundary.
- **A red that comes and goes is a race the port exposed — force the
  order before fixing it.** One plain run failed
  `deepseek-messages-degraded-replay` on a job-completion notice the
  fixture never had; ten isolated replays passed. Read the two
  continuations that hang off one event — here the job's producer and the
  foreground call, both on the managed range's settlement — and force the
  losing order with a temporary delay: three failures in three at this
  tree, and the same in a worktree at the fork's HEAD, so the race was
  the fork's own and the port had only shifted the timing. Fix it so the
  order no longer matters (the call holds its wait from its first line),
  keep the forcing to prove it, then replace the forcing with a spec that
  needs no delay — a stub whose result arrives after the settlement has
  landed — and check that the spec fails on the old source.
- **One golden is a race the fork has carried since 2.4.35 — know it
  before re-recording it.** `apps/web/tests/minimal-preset.snapshot.ts`
  ("expands the completed persistent Bash call") pins a changed-files card
  with two detected files; a full run under load sometimes lists one. The
  second file is the session's creation checkpoint
  (`.dsh-storages/session_projcache/sessions/minimal-preset-smoke.json`),
  written about 30 ms after `agents.create` returns — `session/created`
  fires it un-awaited — while the test sends the prompt at once. The turn
  watcher (chokidar, `ignoreInitial`, ready asynchronously) reports it only
  if it is ready inside those 30 ms, and it stops at the record attempt
  before `turn/end`. Proven by making the test wait for that file: five of
  five runs then show the single-file row, the failing run's diff exactly.
  It is the fork's test setup, not the port: the scaffold keeps
  `.dsh-storages` inside the workspace, and `writeEveryEvents` /
  `writeIntervalMs` (200 / 5000) leave the creation write as the only one
  that can land in that turn. Re-run before touching the golden. A
  deterministic scenario is the maintainer's decision — the test waits for
  the checkpoint before the prompt and the golden loses the second file,
  or the watcher skips `.dsh-storages`, which is a behaviour change — so
  it was left as it is and recorded here.

### 11.9 Ledger of the 2.4.68 port

Upstream survey: `/run/media/veracrypt1/devpod/DSH/upstream-survey-267.md` (first-parent commits after `dsh-v0.2.2-alpha.2`; base stays `37b92228c1` / 2.4.67). `sha` is the PR merge commit. **Whole** means every hunk on a file the fork has is byte-identical to upstream; adapted hunks carry `fork(upstream-port):` and a FORK.md §2 row.

| PR — `sha` | What came in | State |
|---|---|---|
| #9421 `94cc2129ad` | app-boot fail-loud diagnostics include nested failure stacks | whole, README keeps this base's required-entry names |
| #8841 `bd00924c79` | gateway stream reopens only after the replacement generation is ready | adapted via `RemoteStreamSocketLostError`; README adapted |
| #8631 `953bf7bc58` | submitted question answers drop the Recommended suffix | whole |
| #8669 `fa2538bd34` | shared `dsh-error` package, `errorMessage` renderer, messageless cancellation classification | adapted to this base's error package/imports; upstream-only SkillError/PluginToolError hunks dropped |
| #9722 `0af9d1c040` | HMR reads plugins only from evaluated modules | whole |
| #9714 `9ee85ec235` | pi-ai classifies failures by the response pi-ai reports | dropped: needs pi-ai 1.7 error-response `onResponse` and 413 overflow detection; this base pins 1.3.0 (11.4) |
| #9740 `34c4d42c61` | subagent settlement diagnostic names failure code/HTTP status or user stop | adapted to this base's snapshot capture; tests adapted to childId/interrupt authority |
| #8725 `0d7109af6d` | running status row unselectable | whole |
| #9849 `ebab7ed111` | quote line breaks typed beside quotes; quote preview sample | adapted to this base's fixture (no table sample); source/tests whole |
| #9200 `0d8008b515` | quote paragraph selection ending after its message | adapted `sourceOf` shape |
| #9634 `557e6d85a4` | omit request body on streaming GET/HEAD in http-bridge | whole |
| #9017 `a5b9c40d3f` | config editor saves settings into existing home overrides | dropped: assumes upstream's later config-editor add/remove/commit refactor; this base has the smaller editor (11.4) |
| #10105 `ea6b8d088b` | Anthropic routes can declare mid-conversation system/tool changes | adapted without unported `supportsMessageThreads`/tool-schema docs |
| #9098 `5bff0c61e7` | clear session removal when the Host lists the session again | whole |
| #9648 `65453f4932` | keep partial grep/glob results when ripgrep exits 2 | adapted to this base's local search-core (no exec-host); README adapted |
| #10094 `6b39c7c938` | quote button anchor across inline code | whole |
| #10198 `7f854303b4` | pi-ai estimates request-image tokens for context/compaction | adapted to this base's imports/model id/export list |
| #10194 `cab3173e80` | keep unsent question answers and queued edits in the composer | adapted to this base's hook layout/queue scenario/test constructor |
| #10493 `e15a8519cb` | pi-ai 2000px default image dimension limits | adapted fixture routes; source/docs whole |
| #9778 `6f9ad20e34` | pi-ai Off follows provider; drop redundant default | not ported: maintainer excluded it pending the SLR reasoning-level redesign |

**Skipped from this survey:** #9714 and #9017 (base incompatibilities above), #9778 (maintainer decision), and the Tier 2/Tier 3 lists in the survey file (not approved).

### 11.10 Ledger of the 2.4.69 port

Upstream survey: `/run/media/veracrypt1/devpod/DSH/upstream-survey-267.md` (first-parent commits after `dsh-v0.2.2-alpha.2`; base stays `37b92228c1` / 2.4.68). `sha` is the PR merge commit. **Whole** means every hunk on a file the fork has is byte-identical to upstream; adapted hunks carry `fork(upstream-port):` and a FORK.md §2 row.

| PR — `sha` | What came in | State |
|---|---|---|
| #10627 `6066d49473` | dockkit floating window stops following the mouse after release | whole, path-adapted to this base's `src/components`; skipped absent `scripts/css-selectors.baseline.json` |
| #10264 `9e44dae155` | right sidebar shows the destination layout at once on a Session switch | adapted tests/READMEs: kept this base's default-open effect, breakpoint literal, and persistence key; source whole |
| #10244 `b51de6c51e` | session-title caches the latest title snapshot in projection state | whole; test adapted to this base APIs |
| #10182 `775e5c463c` | plugin inventory read only after a failed bundle read | whole; tests/READMEs adapted to this base plugin-manager |
| #9948 `e9aa5101fc` | streaming chunks no longer publish a Session snapshot | whole; test import adapted to this base brand path |
| #9571 `35b3527a2c` | projection-cache records load without deep validation; compact per-record JSON | whole; README adapted to this base wording |
| #9971 `ca4e5496e4` | show the turn rail when the gutter fits | adapted rail CSS and conversation variant attribute for this base layout; tests/READMEs adapted |
| #9591 `3d9d014c07` | workspace file listing without ripgrep path sorting | whole; README adapted to this base wording |
| #9915 `4441d0e724` | keep Markdown tables within assistant replies | adapted CSS, VFS fixture, and e2e to this base; READMEs adapted |
| #9868 `d06f297943` | keep dragged sidebar and right-panel widths after reload | adapted tests/READMEs to this base (no folded-landscape state; fork 30% right-panel default) |
| #9690 `1d4ae6e22c` | localize conversation style updates to their readers | skipped: depends on absent `ui-session-panel`/end-reserve CSS |
| #9747 `81e41bb4d5` | align dockkit tab chips natively and draw strip fades in CSS | whole, path-adapted; e2e adapted by dropping the mobile case whose helpers this base lacks |
| #9628 `d0129354ba` | resolve Session cwd and list directories once at startup | whole; tests/README/docs adapted to this base |
| #9610 `b86232d9b3` | decode historical images with native base64 | whole; benchmark path and catalog record adapted |
| #9642 `30e68750d0` | trajectory keeps turns in log order for late first requests | adapted layout/types to this base's older trajectory view types |
| #9110 `d59cfd5425` | cache plugin display metadata in the plugin manager | adapted cache source/tests/READMEs to this base plugin-manager |
| #9587 `6904d8a55b` | index V4 retry relationship validation | whole; note pairing record adapted |
| #9609 `97fe331a2f` | plugin manager keeps Enable now in view when install details are open | whole; README adapted to this base |
| #9596 `c4a48a693f` | warm the markdown highlighter during idle time | whole, path-adapted to `src/markdown`; test adapted |
| #8916 `6eece6873e` | archive all sessions from the Workspace menu | adapted heavily: archive-all/follow-up event in workspace registry, commands, ui-workspace toast and rows menu (base lacks workspace-menu extension point); skipped forge worktree cleanup; tests/READMEs/docs adapted |
| #9169 `3ac9e7789b` | self-owned Markdown math grammar; avoid dollar/unclosed `$$` misrender | adapted parser/renderer/fixtures/tests to this base; removed math deps; READMEs adapted |
| #9461 `eb2ffd3aa7` | Connection recovery ignores browser network reports; no column for empty sidebar | adapted connection/layout tests and READMEs to this base (no folded-landscape/drawer) |

**Skipped from this survey:** #9690 (base incompatibility above). The Tier 3 list in the survey file was not approved.

### 11.11 Ledger of the 2.4.70 port

Upstream survey: `/run/media/veracrypt1/devpod/DSH/upstream-survey-267.tsv` (Tier 3 small fixes). `sha` is the PR merge commit. **Whole** means every hunk on a file the fork has is byte-identical to upstream; adapted hunks carry `fork(upstream-port):` and a FORK.md §2 row.

| PR — `sha` | What came in | State |
|---|---|---|
| #9552 `375c6b289d` | terminal delivers input-method commits xterm.js drops | adapted terminal wiring/tests to this base; new `terminal-ime.ts` whole |
| #10411 `38eaa723db` | newly added DeepSeek model row starts with image input selected | source whole; tests/docs adapted to this base |
| #9397 `af089f8519` | DeepSeek reports malformed completed tool arguments as `INVALID_TOOL_ARGUMENTS` | adapted to this base's translate path/tests/READMEs |
| #9457 `167ddb885a` | document preview empty state vertically centred | whole |
| #10535 `d2ae5475bd` | schedule task editor title/group/label hierarchy | skipped: base lacks `TaskEditorFields` and `schedule-manual.e2e.ts`; UI differs |

**Skipped from this selection:** #10535 (base-incompatible schedule editor); the rest of Tier 3 was reviewed and not selected.

### 11.12 Ledger of the 2.4.73 port

Upstream survey: `/run/media/veracrypt1/devpod/DSH/upstream-survey-272.md` (first-parent commits `9e7a095561..dsh-v0.4.0-alpha.1`; base stays `0.2.2-alpha.2`). `sha` is the PR merge commit. **Whole** means every hunk on a file the fork has is byte-identical to upstream; adapted hunks carry `fork(upstream-port):` and a FORK.md §2 row.

| PR — `sha` | What came in | State |
|---|---|---|
| #10962 `b03a45a715` | workspace-change snapshots disable repository/worktree Git filters, tolerate unresolvable filters, and renormalize filtered paths in the private index | `git.ts` whole; `recorder.ts` adapted around the fork watcher/log; tests and READMEs adapted to this base |
| #10435 `e4b22b643b` | JSONL listing skips `.dsh-mkdir-*` staging directories and tolerates vanishing project directories | source whole; tests adapted to this base's `SessionId` constructor |
| #10721 `a7cef9f30d` | paragraph quotes stay intact when the selection crosses folded tools | source adapted only at the existing `fork(upstream-port)` marker; tests/README whole on this base |
| #10725 `77c54cdc51` | composer plus menu stays open while typing a path and does not reopen after dismissal on focus restoration | source/tests/README whole |
| #10791 `7d91796806` | timeout-promoted foreground shell result stays generic instead of reporting exit code 0 | source whole; tests adapted to this base's BashRow DOM; skipped the unrequested PowerShell description bypass; README adapted |
| #11024 `7d8b794294` | system-prompt identity, runtime-context, persona, and tool-order settings apply live without restarting the plugin | adapted to this base's older SystemPrompt (no section-retirement notices; all config fields volatile; invalid tool-order updates log and keep the running order); tests/READMEs and the agent-loop-testkit schema input type adapted |
| #10359 `2857b87fad` | `ConnectionWebSocket.send` accepts binary payloads via the platform signature | source/docs whole; no test surface |

**Skipped from this selection:** #10282 `5cfadce5f9` (PTC per-tool Markdown sections: targets the newer `tool-registry-ptc` package and regenerates the PTC snapshot corpus, not a low-effort port); `7443bbab02` user-questions pause fix (this base has no `agent/paused`/`agent/resumed` API); #10937 and #10736 were not selected by the maintainer; the Tier 3 list was not selected.

### 11.13 Ledger of the 2.4.74 port

Upstream survey for `dsh-v0.4.0-alpha.1`; base stays `0.2.2-alpha.2`. Whole means the package or file is upstream's copy adapted only to this base's imports/types; adapted hunks are recorded in FORK.md §2.

| PR — `sha` | What came in | State |
|---|---|---|
| #10770 `4259285563` | PDF.js document viewer with page toolbar, notices and virtualized text rendering | adapted to this base's preview stack: no `useDocumentPortal`, React 18 typings, scrollport navigation compatibility; tests ported where this base's harness supports them |
| #10575 `276dbff10f` | independent `ui-code-viewer` package and `code.viewer` Factory using CodeMirror | package and Factory whole on this base; tests adapted to local synced-config/theme helpers |
| #10847 `f853a22c5d` | shared/per-task auxiliary-model selection for session titles, Auto review and translation, plus `LlmRuntime.isModelInCatalog` | auxiliary-model package whole; session-title/Auto review adapted; translator keeps this base's storage/providers and adds the `llm` auxiliary provider |
| #10834 `174f2b7498` | Models-page auxiliary model/effort selectors and settings metadata | adapted to this base's older `ui-settings-models` store and `session-controller` model catalog; timeline task omitted because this base has no timeline package |
