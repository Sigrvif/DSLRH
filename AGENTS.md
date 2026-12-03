# AGENTS.md — DSLRH (DeepSeek Local Runtime Harness)

DSLRH is a local fork of **DeepSeek Harness v0.2.2-alpha.2** (branch `context-editor`) for offline testing against the SLR Runtime, an OpenAI-compatible local model server. It is not published to npm: it ships as versioned 7z archives (`dslrh-linux-x64-v*`, `dslrh-windows-x64-v*`) from the fork's GitHub releases. This file carries only what upstream's own instructions do not — standing orders, the commands with a catch, and where each subject is documented. Everything longer lives in the documents it links.

## Fork rules

- Every hunk the fork writes in an upstream file carries a `fork(<topic>):` marker. A new package gets a [FORK.md](FORK.md) §1 row and a marked edit a §2 row, in the same change. Look up the file you are touching there before you change it. One exception: a **verbatim port** — a hunk byte-identical to a newer upstream commit — carries no marker and is recorded in the port ledger ([UPSTREAM-UPDATE.md §11](UPSTREAM-UPDATE.md#11-selective-ports-ahead-of-a-release)).
- Documentation calls the project DSLRH. Package names, plugin ids and CLI names stay `@deepseek-ai/dsh-*` / upstream-shaped; do not rename code identifiers.
- A change to shipped behavior, composition, data, settings, the model-facing surface, or the host/network footprint updates the matching [docs/dslrh/](docs/dslrh/README.md) file in the same change. [03-host-and-network.md](docs/dslrh/03-host-and-network.md) is exhaustive by design: every spawned process, write outside `DSH_HOME`, and reachable endpoint carries a row with its trigger and off switch. Doc claims are verified against the shipped composition, not source comments. Accuracy over reassurance: where a guard is absent, the doc says so.
- Every shipped change bumps `dshFork.version` (root `package.json`), `bundle/VERSION.txt` and `bundle/README.md`.
- No secrets in the repository: `bundle/dsh-home-template/` deliberately omits `.credentials.yaml` and `.anonymous-user-id`; the harness mints both at first boot.
- A new English-only document is recorded in `scripts/translation-pairing.manifest.json`, or `pnpm run doc-sync` fails.
- Commits: `git -c user.name=fork -c user.email=fork@local commit …`. Build only at a clean HEAD — a dirty tree stamps `-dirty` into the client build.
- Bundles are assembled, verified and published only through the scripts in [bundle-tools/](bundle-tools/README.md), never by hand.
- A newer upstream release comes in only through [UPSTREAM-UPDATE.md](UPSTREAM-UPDATE.md): a second import commit on the previous one, merged and resolved by conflict class, or — between releases — chosen commits ported one at a time under its §11 and recorded in its ledger. Never merge upstream ad hoc, never copy upstream files in by hand.

## Commands

```sh
pnpm install                                   # pnpm workspaces, node >= 24.9
pnpm vitest run packages/<group>/<pkg>         # focused suites, run per package
NODE_OPTIONS=--max-old-space-size=8192 pnpm run build --serial   # the 10-gate graph, at a clean HEAD
pnpm run typecheck                             # host + client aggregates
pnpm run lint                                  # oxlint, type-aware
pnpm run hygiene                               # manifests, dependencies, consumers
pnpm run doc-sync                              # documentation gates: docs, catalogs, pairing
DSH_EXAMPLE_MODE=lib pnpm run test:snapshot    # recorded sessions; `lib` needs a prior build
pnpm run test:expected                         # owner-local process expectations
pnpm dsh web                                   # run from source; dev profiles need no key
```

`pnpm run test` runs the whole corpus, and mixed-package vitest runs carry ~14 pre-existing cross-file isolation failures from the baseline — run suites per package. Coverage gates and real-API e2e are upstream CI conventions and are not run here.

## Run relevant checks locally

The fork has no CI: every gate is run by hand, and a report names only the commands actually run. Match evidence to the surface — focused suites for the changed packages, `lint`, `hygiene`, `doc-sync` and `typecheck` for any source change, the full `pnpm run build` before claiming completion. A change to model- or user-visible output also refreshes the recorded-session snapshots it touches (`DSH_SNAPSHOT=refresh`, then a plain run must pass).

Feature claims are verified against the real bundle, not only unit tests: `verify-trees.sh` and `smoke-linux.sh` on every assembled tree, and a wire check for the behavior changed — [bundle-tools/README.md](bundle-tools/README.md#verifying-a-feature-against-a-built-tree).

## Conventions

Upstream's coding standards govern every edit. The full list as the fork inherited it is the root file of the pristine baseline commit — `git show "$(git log --grep='^upstream: .*(pristine baseline)' --format=%h -1)":AGENTS.md` reads it; package rules are in [packages/AGENTS.md](packages/AGENTS.md), review-enforced rules in [docs/defensive-patterns/](docs/defensive-patterns/README.md), extension points in [docs/architecture.md](docs/architecture.md). The rules most easily missed:

- **Registrations are effects**: contributions go through `ctx.effect()` / `ctx.on()`; registries return disposers.
- **Waterfall listeners must call `next()`** to delegate; returning without it short-circuits the chain.
- **Model-visible ⟺ logged**: anything reaching a model request must be reconstructable from the session log.
- **Plugins, not loop changes**: new behavior goes on documented extension points; `agent-loop` changes update `docs/architecture.md`.
- **No hardcoded tunables in plugins**: deployment-varying choices are validated `Config` fields; a `DEFAULT_*` constant is not configurability. Volatile fields (`z.<type>().default(...).volatile()`) are read per use and update live without remounting.
- **Misconfiguration fails loud**; never silently skip a missing referent.
- **Typed boundaries**: branded ids (`Branded<B>`), no new `as unknown` casts, JSDoc with `@param`/`@returns` on non-obvious exports (`verify-no-unknown-casts`, `verify-export-jsdoc`).
- **Client UI copy is locale-owned** (typed dictionaries and `t`); the fork's own additions ship all eight languages.
- **Vendoring:** the vendored sources are pinned — vendor is [rescoped](docs/rescope.md) and `private: true`. Harness packages declare `@deepseek-ai/cordis` in `peerDependencies`/`devDependencies`.
- **Tests and comments:** tests describe behavior — change obsolete behavior with its tests; comments state contracts, not reasoning transcripts; files end with exactly one trailing newline.

## Where to look

| Subject | Document |
|---|---|
| Moving the fork to a newer DeepSeek Harness release: survey, import, merge, conflict classes, posture, release; porting single commits ahead of a release (§11) | [UPSTREAM-UPDATE.md](UPSTREAM-UPDATE.md) |
| Fork inventory, upstream sources, known boundaries | [FORK.md](FORK.md) |
| Assembling, verifying, packing and publishing the bundles; wire checks | [bundle-tools/README.md](bundle-tools/README.md) |
| What the shipped package is, does and touches: processes, files, endpoints, settings, environment variables | [docs/dslrh/](docs/dslrh/README.md) |
| Starting, connecting to SLR Runtime, troubleshooting, upgrading, resetting settings (the README that ships) | [bundle/README.md](bundle/README.md) |
| Where settings are stored: the profile patch `dsh-home/profiles/<profile>/cordis.patch.yml`; credentials `dsh-home/.credentials.yaml` | [docs/dslrh/04-data-and-settings.md](docs/dslrh/04-data-and-settings.md) |
| Release history | [bundle/VERSION.txt](bundle/VERSION.txt) |
| Repository layout and package groups | [packages/README.md](packages/README.md) |
| Documentation standard: tiers, one home per fact, word budgets | [docs/AGENTS.md](docs/AGENTS.md) |
| Testing policy | [docs/testing.md](docs/testing.md) |
| Vendoring: pinned, rescoped Cordis; the fork-extended `pi-ai` patch | [docs/rescope.md](docs/rescope.md), [vendor/README.md](vendor/README.md) |

## Editing these instructions

`CLAUDE.md` symlinks `AGENTS.md` at root and in `packages/`; edit the real file. What belongs here is whatever an agent would otherwise miss or have to hunt for, and the file may grow for that. The `verify-doc-budgets` ceiling is never a reason to leave something relevant out: move detail into the document that owns it and link it, and raise the ceiling when the words are needed. A new upstream source, bundle artifact or verification rig is documented where it is owned and linked from the table above — and in [docs/dslrh/](docs/dslrh/README.md) too when it changes shipped behavior.
