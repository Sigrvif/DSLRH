# Bundle assembly tools

Both bundles share ONE recipe: a hoisted pnpm deploy of the fork's CLI
(`@deepseek-ai/dsh`) becomes `app/` on both platforms; Windows additionally
swaps the platform-gated native packages for their proven win32
counterparts. The trees are assembled and checked by the scripts in this
directory. Run everything after `pnpm run build`, from the repository root.

**Do not assemble a tree by hand, and do not rebuild one from the pristine
upstream bundles.** The 2.4.36 trees were, and shipped a Windows GUI
launcher that exited before the server started, the profile files one
directory level too high on both platforms (which silently undid settings
changes), and a scratch script out of the deploy directory. Nothing looked,
because the recipe lived only in this page and in memory.

## Where things live

The scripts locate everything from their own position in the checkout;
nothing is specific to one machine. `OUT` is the directory that holds the
checkout, the two trees, the deploy and the archives. Its default is the
checkout's parent directory; set `OUT=` to use another one.

```
OUT/
  dsh-fork/             this checkout
  .deploy-hoisted/      the pnpm deploy (step 1)
  DSLRH-Linux/          the assembled trees
  DSLRH-Windows/
  dslrh-<platform>-x64-v<version>.7z
  dsh-linux-x64/        optional: the pristine upstream bundles
  dsh-windows-x64/
```

A new machine needs only the checkout and the latest released pair, extracted
into `OUT`: `node/`, `browser/` and `examples/` come from the pristine
upstream bundles when they are in `OUT`, otherwise from the previous
`DSLRH-*` trees, and the win32 natives always come from the previous Windows
tree. Host tools: Node.js >= 24.9 and pnpm (the repository's own
requirements), `python3` and `7za`; `zstd`, `curl` and `Xvfb` for the checks
below; `gh`, logged in to the fork's GitHub repository, to publish.

Refresh flow:

1. `pnpm --filter @deepseek-ai/dsh deploy --prod --config.auto-install-peers=true --config.node-linker=hoisted ../.deploy-hoisted`
   (the ignored-build warning for dsh-subprocess-local is expected; the
   spawn helper is prebuilt inside the tree). `../.deploy-hoisted` is
   `$OUT/.deploy-hoisted` for the default `OUT`. If a previous cycle's
   deploy directory is still present, remove it first — pnpm refuses a
   non-empty target (`ERR_PNPM_DEPLOY_DIR_NOT_EMPTY`, hit opening the
   2.4.41 cycle). Keep scratch files out of the deploy directory —
   everything in it ships as `app/`.
2. `python3 bundle-tools/hoist-parity.py` — the deploy aborts partway
   (ERR_PNPM_IGNORED after ~325 of 352 fork packages; the abort is chronic
   and benign) and misses packages plus the src/ trees of ./src-exporting
   packages. Since 2.4.30 the script backfills from the WORKSPACE build
   output first, so a changed package never ships stale; the previous Linux
   tree (`$OUT/DSLRH-Linux`) remains the fallback for packages absent from
   the workspace (vendored natives). Verify freshness anyway before
   continuing — grep a marker of each changed package in the deploy (the
   2.4.30 cycle shipped a stale bash-local because the old script backfilled
   it from the 2.4.29 bundle).
3. `bundle-tools/assemble-trees.sh` — builds both trees in `$OUT/.staging/`,
   runs `verify-trees.sh` on each, and only then replaces `$OUT/DSLRH-Linux`
   and `$OUT/DSLRH-Windows`. Windows goes first: its native swap reads the
   win32 binaries from the previous Windows tree, so that tree must still be
   in place.
4. `bundle-tools/smoke-linux.sh "$OUT/DSLRH-Linux"` — boots the tree through
   its own `./dsh-gui` and checks that settings land where they take effect.
5. Pack, in `OUT`: `7za a -t7z -mx=9 dslrh-linux-x64-v<version>.7z DSLRH-Linux`
   and the same for `dslrh-windows-x64-v<version>.7z DSLRH-Windows`.
6. Verify the archives, not just the trees: extract each to a scratch
   directory and run `verify-trees.sh` on the extracted folder (Linux also
   gets `smoke-linux.sh`). A Linux build host cannot execute Windows; the
   Windows checks are structural plus the byte-identity of
   `browser/gui-launcher.js` with the repository copy — the file the 2.4.36
   archive got wrong.
7. Publish. Push the release commit, then create the release with both
   archives and a notes file written beforehand:

   ```sh
   gh release create v<version> -R Sigrvif/DSLRH --target <release commit> \
     --title "$(head -1 <notes.md>)" \
     --notes-file <notes.md> "$OUT/dslrh-linux-x64-v<version>.7z" "$OUT/dslrh-windows-x64-v<version>.7z"
   ```

   Without `--title` the release is named after the tag, not the notes'
   first line as every earlier release is. The notes state what changed,
   how to upgrade, and exactly what was and was not verified. Read the
   release back before trusting it: `gh release view v<version> -R
   Sigrvif/DSLRH --json assets` lists each asset's `digest`,
   which must equal the local `sha256sum`, and `gh release list` must show
   the new release as Latest.
8. Prune and sweep. Delete the previous pair of archives from `OUT` (each
   release carries everything done so far) and the scratch directories, and
   make sure nothing started for a verification is still running — servers,
   stub browsers, LibreWolf (`pgrep -af 'app/lib/bin.js|librewolf'`).

## What the scripts check

`verify-trees.sh <tree> <linux|windows> [version]` is read-only and runs
every check:

- the launch chain, file by file: `app/lib/bin.js`, the runtime, both
  launchers, `browser/gui-launcher.js`, the bundled browser — and that the
  GUI launcher accepts the deploy entry and is the repository's copy;
- the bundled skills root the launchers export;
- `librewolf.cfg` keeps the fork's `devtools.debugger.remote-enabled` line
  and the userChrome stylesheets pref; `browser/userChrome.css` is the
  repository copy and `gui-launcher.js` installs it into the browser
  profile;
- `dsh-home` is exactly the shipped template: `dsh-home/profiles/web/*` and
  nothing else. dsh reads a `cordis.patch.yml` at the **top** of `dsh-home`
  as a home-level patch that outranks the profile's own, so profile files
  one level too high undo settings changes (the 2.4.36 defect);
- launchers in the line-ending form each shell needs, and executable where
  that applies;
- exactly this platform's native modules, none of the other platform's, and
  no package copied into itself;
- no symlinks except pnpm's POSIX `node_modules/.bin` shims, which 7-Zip
  dereferences into plain files;
- `app/` holds only the deployed package, and the root carries README,
  VERSION, licences, examples and `docs/`;
- `VERSION.txt` names the expected version (the repository's
  `dshFork.version` when run from `assemble-trees.sh`).

`smoke-linux.sh <tree>` copies the tree's `dsh-home` to a scratch directory
and runs the real `./dsh-gui` with a stub browser: the server must report
its token URL, the UI must load over it, and the launcher must stop the
server and exit cleanly when the "window" closes. It then changes the
default model in the profile layer — what the Settings UI does — and reads
it back from `--dump-config`: the change must be the effective one.

`swap-win32-natives.sh [source] <destination>` copies the win32 natives
from the previous Windows tree (or `source`) into the `node_modules` being
assembled and removes the Linux ones. The destination is required: the swap
must not run in place on the previous tree.

## Verifying a feature against a built tree

`verify-trees.sh` and `smoke-linux.sh` prove that a tree is put together
right. A behavior claim — a prompt section renders, a tool narrows the
catalog, an edit changes the next request — is proven against the real
server of an assembled or freshly extracted tree, not only by unit tests.
Run against a scratch copy of the tree's `dsh-home` (`DSH_HOME=`), as
`smoke-linux.sh` does, so the tree itself stays untouched.

**Model requests.** Run a minimal fake OpenAI-compatible server on
`127.0.0.1:1234` that logs every request body to a JSONL file. The shipped
provider already targets `http://127.0.0.1:1234/v1`, so the tree's requests
arrive there without configuration. Boot the tree's server with the
launcher's environment (`SLR_RUNTIME_API_KEY=slr-local`,
`DSH_BUNDLED_SKILL_DIR=<tree>/app/node_modules/@deepseek-ai/dsh-superpowers-skills/skills`),
create a session and send prompts over the wire API: `/connect?token=` then
`POST /api/<ns>/<method>` with `{type:'client-request', rpcId, method,
payload:{args}}` (`session/create`, `session/prompt`, `session/wait`). Read
the assertions from the fake's request log and from the session log
(`dsh-home/sessions/*/**.jsonl.zstd`, read with `zstd -dc`).

**UI.** Xvfb on display `:61` plus the bundled LibreWolf started with
`--remote-debugging-port 9222` (`devtools.debugger.remote-enabled` is
fork-enabled in the shipped `librewolf.cfg`), driven over WebDriver BiDi at
`ws://127.0.0.1:9222/session`. The launcher must `mkdir -p` the `--profile`
directory first: LibreWolf refuses a missing profile directory, and windowed
mode hides the error as a silent startup hang.

## Canonical bundle sources (repo copies)

The hand-authored files of each bundle tree live in this repository, so a
checkout alone can reproduce a bundle; the trees are downstream copies:

- `bundle/launchers/` → tree root (`dsh`, `dsh-gui`, `dsh.cmd`, `dsh-gui.cmd`)
- `bundle/browser/gui-launcher.js` → `browser/gui-launcher.js`. The fork's
  copy accepts the deploy closure's `app/lib/bin.js` (the npm-tree layout
  stays as the fallback), mirrors `gui.log` to the console, and on Windows
  waits until no LibreWolf process holds the profile before stopping the
  server. The pristine upstream bundles carry the unpatched file, which
  knows only `app/node_modules/@deepseek-ai/dsh/lib/bin.js`; both platforms
  ship this same file.
- `bundle/dsh-home-template/profiles/web/` → `dsh-home/profiles/web/`
  (this is the "reset to pristine" step). The template deliberately omits
  `dsh-home/.credentials.yaml` and `dsh-home/.anonymous-user-id`: the
  harness mints both at first boot, so no secrets enter version control.
- `bundle/README.md` and `bundle/VERSION.txt` → tree root (edit the repo
  copy and re-copy into both trees together, as before).
- `LICENSE` and `THIRD_PARTY_NOTICES.md` (repo root, upstream files) → tree
  root, so every archive states its own terms (since 2.4.18).
- `docs/` → tree root: the repository's whole `docs/` tree, of which the
  fork's user documentation `docs/dslrh/` is the part the bundle README
  indexes.

After editing a launcher or the SLR preset patch, update the repo copy; the
next `assemble-trees.sh` carries it into both trees.

## Sources that are not in the repository

- `node/`, `browser/` and `examples/` come from a base tree in `OUT`: the
  pristine upstream bundle when it is there (`dsh-linux-x64/DSLRH-Linux` for
  Linux, `dsh-windows-x64` for Windows), otherwise the previous tree of the
  same platform (`DSLRH-Linux`, `DSLRH-Windows`) — Node.js v24.22.1,
  LibreWolf 162.0-1 and the SLR example patch. `assemble-trees.sh` overlays
  `gui-launcher.js` from the repository and applies the one-line
  `librewolf.cfg` change; the Linux base already carries both, the pristine
  Windows base carries neither. On Linux it also restores the bundled
  `node/bin/{npm,npx,corepack}` shims (the 7z payload carries empty
  placeholders where upstream Node has symlinks), so an npx-based MCP server
  runs the bundle's Node rather than a system install.
- The win32 natives come from the previous Windows tree
  (`$OUT/DSLRH-Windows/app/node_modules`). Re-fetch the win32 artifact for
  any native dependency that bumped versions upstream; `swap-win32-natives.sh`
  refuses to run when a source package is missing.

### Updating the bundled browser

The repository carries no browser binaries; `browser/librewolf` in each base
tree is assembled from the official LibreWolf release payloads.

- **Linux:** the official AppImage is a SquashFS image, so it extracts
  without FUSE: `7z x librewolf-<version>-linux-x86_64-appimage.appimage`
  (7-Zip reports `Type = SquashFS` and the offset). Copy the extraction root
  — `AppRun`, `.DirIcon` (dereference the symlink to a regular PNG, as the
  shipped tree has no symlinks), `librewolf.png`,
  `net.librewolf.LibreWolf.desktop`, and `usr/` — into
  `browser/librewolf/`. The version and build are in
  `usr/bin/application.ini`.
- **Windows:** the official portable zip wraps the application in a
  versioned directory (`librewolf-<version>/`) with a portable launcher,
  `Profiles/`, and updater scripts. Ship only its inner `LibreWolf/`
  directory as `browser/librewolf/LibreWolf/`; the version and build are in
  `LibreWolf/application.ini`.
- Re-run `assemble-trees.sh`: it applies the fork's two `librewolf.cfg`
  lines (`devtools.debugger.remote-enabled`, and the userChrome stylesheets
  pref) to the staged cfg, ships `bundle/browser/userChrome.css` beside the
  GUI launcher, and `verify-trees.sh` asserts all of it along with the
  launcher chain. Record both
  `application.ini` versions/build IDs and the source payload sha256s in the
  release notes; treat a browser more than a release cycle old as a release
  blocker (it renders arbitrary model-visited web content as your user).

The flat trees contain no package-directory symlinks, so `.7z` round-trips
safely on both platforms. Do not ship a symlinked pnpm closure via 7z — 7-Zip
dereferences the links while packing and cannot restore them on extraction
(verified broken in the 2.0.0 cycle).
