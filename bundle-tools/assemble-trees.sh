#!/bin/bash
# Assemble both DSLRH bundle trees from their canonical sources, verify each
# one, and only then let them replace the previous trees.
#
#   assemble-trees.sh [all|windows|linux]        (default all)
#
# Everything is located from this script's position in the checkout. OUT is
# the directory that holds the checkout, the two trees, the deploy and the
# archives — by default the checkout's parent, so a release pair extracted
# next to a fresh clone is all a new machine needs. Override through the
# environment:
#   OUT           the directory above
#   DEPLOY        the hoisted pnpm deploy of @deepseek-ai/dsh with
#                 hoist-parity.py already applied
#   LINUX_BASE    tree supplying node/, browser/ and examples/ for Linux
#   WINDOWS_BASE  the same for Windows
#   WIN32_SRC     node_modules holding the win32 natives (the previous
#                 Windows tree)
# A base tree is the pristine upstream bundle (dsh-linux-x64/DSLRH-Linux,
# dsh-windows-x64) when it sits in OUT, otherwise the previous tree of the
# same platform. Everything else is a file of this repository.
#
# Windows is assembled first: its native swap reads the win32 binaries from
# the previous Windows tree, so that tree must still be in place. Neither
# tree is replaced until every requested tree has passed verify-trees.sh.
#
# Do not assemble a tree by hand. The 2.4.36 trees were, and shipped a dead
# Windows GUI launcher, a profile one directory level too high on both
# platforms, and a scratch script out of the deploy directory.
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd -- "$HERE/.." && pwd)"
WHICH="${1:-all}"
case "$WHICH" in all|windows|linux) ;; *) echo "assemble-trees: expected all, windows or linux, got '$WHICH'" >&2; exit 2 ;; esac

OUT="${OUT:-$(dirname -- "$REPO")}"
DEPLOY="${DEPLOY:-$OUT/.deploy-hoisted}"

# base_tree <pristine upstream bundle> <previous fork tree>
base_tree() {
  if [ -d "$OUT/$1/node" ]; then echo "$OUT/$1"; else echo "$OUT/$2"; fi
}
LINUX_BASE="${LINUX_BASE:-$(base_tree dsh-linux-x64/DSLRH-Linux DSLRH-Linux)}"
WINDOWS_BASE="${WINDOWS_BASE:-$(base_tree dsh-windows-x64 DSLRH-Windows)}"
WIN32_SRC="${WIN32_SRC:-$OUT/DSLRH-Windows/app/node_modules}"
STAGING="$OUT/.staging"
VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["dshFork"]["version"])' "$REPO/package.json")"

[ -f "$DEPLOY/lib/bin.js" ] || { echo "assemble-trees: $DEPLOY is not a dsh deploy (no lib/bin.js)" >&2; exit 1; }

# The fork's two LibreWolf changes. The remote-enabled line: the Linux base
# carries it already; the pristine upstream Windows bundle ships the
# preference as false. The stylesheets line loads the profile userChrome.css
# that gui-launcher.js installs (bundle/browser/userChrome.css, which quiets
# the red remote-control stripe over the URL bar). Both no-ops when already
# applied; verify-trees.sh is what proves they landed.
patch_librewolf_cfg() {
  sed -i 's|^pref("devtools.debugger.remote-enabled", false); // default, but subject to branding so keep it$|pref("devtools.debugger.remote-enabled", true); // fork(local-test): the automation rig drives this browser over WebDriver BiDi|' "$1"
  grep -q 'legacyUserProfileCustomizations.stylesheets' "$1" \
    || printf 'defaultPref("toolkit.legacyUserProfileCustomizations.stylesheets", true); // fork(local-test): load the profile userChrome.css that quiets the remote-control stripe\n' >> "$1"
}

# fork(local-test): the upstream Node distribution ships bin/npm, bin/npx and
# bin/corepack as symlinks. The 7z base tree cannot carry symlinks, so those
# entries arrive as empty non-executable files; the launcher's PATH then
# silently resolves a bare npx to a system Node, or fails on a machine without
# one. Rewrite them as wrappers that execute the bundle's own node explicitly:
# npx-based MCP servers must never depend on a system Node install.
repair_node_cli_shims() {
  local bin="$1" pair name js
  [ -x "$bin/node" ] || return 0
  for pair in npm:npm/bin/npm-cli.js npx:npm/bin/npx-cli.js corepack:corepack/dist/corepack.js; do
    name="${pair%%:*}"
    js="${pair#*:}"
    [ -f "$bin/../lib/node_modules/$js" ] || continue
    if [ ! -s "$bin/$name" ] || [ ! -x "$bin/$name" ]; then
      printf '#!/bin/sh\ncase "$0" in\n  */*) here=${0%%/*} ;;\n  *) here=$(command -v -- "$0") || exit 127; here=${here%%/*} ;;\nesac\nexec "$here/node" "$here/../lib/node_modules/%s" "$@"\n' "$js" > "$bin/$name"
      chmod 755 "$bin/$name"
    fi
  done
}

assemble() {
  local platform="$1" stage="$2" base="$3" f
  [ -d "$base/node" ] && [ -d "$base/browser" ] && [ -d "$base/examples" ] \
    || { echo "assemble-trees: $base does not hold node/, browser/ and examples/" >&2; exit 1; }
  echo "==> assembling $stage ($platform)"
  rm -rf "$stage"
  mkdir -p "$stage/app" "$stage/dsh-home/profiles/web" "$stage/examples"

  # The program: the deploy, and nothing else from its directory.
  cp -a "$DEPLOY/." "$stage/app/"

  # Runtime and browser come from the base trees; the GUI launcher is the
  # repository's (it accepts this deploy's app/lib/bin.js entry).
  cp -a "$base/node" "$base/browser" "$stage/"
  cp -a "$base/examples/." "$stage/examples/"
  cp "$REPO/bundle/browser/gui-launcher.js" "$stage/browser/gui-launcher.js"
  cp "$REPO/bundle/browser/userChrome.css" "$stage/browser/userChrome.css"
  case "$platform" in
    linux) patch_librewolf_cfg "$stage/browser/librewolf/usr/bin/librewolf.cfg" ;;
    windows) patch_librewolf_cfg "$stage/browser/librewolf/LibreWolf/librewolf.cfg" ;;
  esac

  # The shipped home sits at the template's own depth: dsh reads a
  # cordis.patch.yml at the TOP of dsh-home as a layer that outranks the
  # profile's own patch.
  cp -a "$REPO/bundle/dsh-home-template/profiles/web/." "$stage/dsh-home/profiles/web/"

  cp "$REPO/bundle/README.md" "$REPO/bundle/VERSION.txt" "$REPO/LICENSE" "$REPO/THIRD_PARTY_NOTICES.md" "$stage/"
  rm -rf "$stage/docs"; cp -a "$REPO/docs" "$stage/docs"

  if [ "$platform" = linux ]; then
    repair_node_cli_shims "$stage/node/bin"
    for f in dsh dsh-gui; do
      cp "$REPO/bundle/launchers/$f" "$stage/$f"
      chmod +x "$stage/$f"
    done
    # fork(apps): the private desktop's runtime — fetched fresh from Debian,
    # hash-checked, closure-verified, and verified again right here; nothing
    # of the machine's graphics stack is bundled (see compositor-runtime.py).
    local index="$OUT/.staging/compositor-index/Packages.xz"
    mkdir -p "$(dirname "$index")"
    curl -sS -L -m 300 -o "$index" "${DEB_INDEX:-https://deb.debian.org/debian/dists/bookworm/main/binary-amd64/Packages.xz}"
    # libgudev is dlopen-only surface for toolkits but a DT_NEEDED of the bundled
    # libwacom whose soname the machine would otherwise satisfy; forced in so the
    # runtime never resolves it from /usr/lib (see compositor-runtime.py verify).
    python3 "$HERE/compositor-runtime.py" fetch "$index" "${COMPOSITOR_WORK:-$OUT/.compositor-work}" \
      "$stage/compositor-runtime" --lib-package libgudev-1.0-0 'sway=sway' 'grim=grim' 'xkb-data:usr/share/X11/xkb'
  else
    # cmd.exe needs CRLF whatever the checkout's line endings are.
    for f in dsh.cmd dsh-gui.cmd; do
      tr -d '\r' < "$REPO/bundle/launchers/$f" | sed 's/$/\r/' > "$stage/$f"
    done
    bash "$HERE/swap-win32-natives.sh" "$WIN32_SRC" "$stage/app/node_modules"
  fi

  bash "$HERE/verify-trees.sh" "$stage" "$platform" "$VERSION"
}

mkdir -p "$STAGING"
case "$WHICH" in
  all) assemble windows "$STAGING/DSLRH-Windows" "$WINDOWS_BASE"; assemble linux "$STAGING/DSLRH-Linux" "$LINUX_BASE" ;;
  windows) assemble windows "$STAGING/DSLRH-Windows" "$WINDOWS_BASE" ;;
  linux) assemble linux "$STAGING/DSLRH-Linux" "$LINUX_BASE" ;;
esac

# Everything requested passed: swap the trees in. The previous ones go under
# .staging first so a failed move leaves them in place.
for name in $(ls -d "$STAGING"/DSLRH-* | xargs -n1 basename); do
  if [ -d "$OUT/$name" ]; then mv "$OUT/$name" "$STAGING/previous-$name"; fi
  mv "$STAGING/$name" "$OUT/$name"
  echo "==> $OUT/$name replaced"
done
rm -rf "$STAGING"
echo "assemble-trees: done (next: smoke-linux.sh on DSLRH-Linux, then pack)"
