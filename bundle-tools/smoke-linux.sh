#!/bin/bash
# Boot a Linux bundle tree the way a user does, and check what a structural
# check cannot: that the launch chain serves the UI, and that a settings
# change written to the profile layer is the one that takes effect.
#
#   smoke-linux.sh <tree-dir>
#
# The tree's own ./dsh-gui starts the server and hands the token URL to the
# "browser" -- a stub here, which loads that URL and exits as a closed window
# would; the launcher then has to stop the server and exit cleanly. The
# shipped dsh-home is copied to a scratch directory first: the tree itself is
# not modified, so this runs on a freshly extracted archive. Windows cannot
# execute on this host; verify-trees.sh is its check.
set -euo pipefail

TREE="$(cd -- "${1:?usage: smoke-linux.sh <tree-dir>}" && pwd)"
SCRATCH="$(mktemp -d /tmp/dslrh-smoke-XXXXXX)"
PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
STUB="$SCRATCH/stub-browser.sh"
SERVER_PATTERN="$TREE/app/lib/bin.js web --no-open --port $PORT"
export STUB_ARGS="$SCRATCH/browser-args.txt" STUB_CODE="$SCRATCH/browser-http.txt"
DECOY_PID=""

failures=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; failures=$((failures + 1)); }
cleanup() {
  # Only a server this run started: the pattern carries this run's port.
  for pid in $(pgrep -f -- "$SERVER_PATTERN" || true); do kill "$pid" 2>/dev/null || true; done
  if [ -n "$DECOY_PID" ]; then kill "$DECOY_PID" 2>/dev/null || true; fi
  rm -rf "$SCRATCH"
}
trap cleanup EXIT

cat > "$STUB" <<'EOF'
#!/bin/bash
# Stands in for the bundled browser: records the launch arguments, loads the
# URL the server handed over, then exits as a closed window would. The token
# URL answers with a redirect that relies on the cookie it sets, so keep a
# cookie jar like a browser would.
printf '%s\n' "$@" > "$STUB_ARGS"
url="${*: -1}"
code="$(curl -s -L -c "$STUB_JAR" -b "$STUB_JAR" -o /dev/null -w '%{http_code}' --max-time 60 "$url" || true)"
printf '%s\n' "${code:-000}" > "$STUB_CODE"
sleep 2
EOF
chmod +x "$STUB"
cp -a "$TREE/dsh-home" "$SCRATCH/home"

# ---- the windowed launcher, end to end --------------------------------
set +e
DSH_HOME="$SCRATCH/home" DSH_GUI_BROWSER="$STUB" STUB_JAR="$SCRATCH/cookies.txt" \
  timeout 120 "$TREE/dsh-gui" --port "$PORT" > "$SCRATCH/launcher.out" 2>&1
status=$?
set -e

if [ "$status" -eq 0 ]; then pass "./dsh-gui exits cleanly once the browser window is closed"
else fail "./dsh-gui exited with status $status (124 = it never finished)"; fi
if grep -q "dsh web: http://127.0.0.1:$PORT/" "$SCRATCH/home/gui.log" 2>/dev/null; then pass "the server reported its token URL to the launcher"
else fail "the server never reported its token URL (gui.log)"; fi
code="$(cat "$STUB_CODE" 2>/dev/null || true)"
if [ "$code" = 200 ]; then pass "the UI loads over the token URL (HTTP 200)"
else fail "the UI did not load over the token URL (HTTP ${code:-none})"; fi
if grep -q "dsh-gui error" "$SCRATCH/launcher.out"; then fail "the launcher logged: $(grep -m1 'dsh-gui error' "$SCRATCH/launcher.out")"
else pass "the launcher logged no error"; fi
sleep 1
if pgrep -f -- "$SERVER_PATTERN" > /dev/null; then fail "the server outlived the launcher"
else pass "the server stopped with the launcher"; fi

# ---- a busy port owned by another DSH_HOME is left alone ---------------
# A second launch on the same port must not stop a live server belonging to
# another home or bundle (the in-harness development hazard); it fails with
# the port-in-use message instead.
DECOY_PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
cp -a "$TREE/dsh-home" "$SCRATCH/decoy-home"
DSH_HOME="$SCRATCH/decoy-home" DSH_TELEMETRY_DISABLED=1 SLR_RUNTIME_API_KEY=slr-local \
  DSH_BUNDLED_SKILL_DIR="$TREE/app/node_modules/@deepseek-ai/dsh-superpowers-skills/skills" \
  "$TREE/node/bin/node" "$TREE/app/lib/bin.js" web --no-open --port "$DECOY_PORT" \
  > "$SCRATCH/decoy.out" 2>&1 &
DECOY_PID=$!
for _ in $(seq 1 100); do
  if grep -q "dsh web: http://127.0.0.1:$DECOY_PORT/" "$SCRATCH/decoy.out" 2>/dev/null; then break; fi
  sleep 0.2
done
if grep -q "dsh web: http://127.0.0.1:$DECOY_PORT/" "$SCRATCH/decoy.out" 2>/dev/null \
  && kill -0 "$DECOY_PID" 2>/dev/null; then
  pass "a second-instance server is live on the busy port"
  set +e
  DSH_HOME="$SCRATCH/home" DSH_GUI_BROWSER="$STUB" STUB_JAR="$SCRATCH/cookies.txt" \
    timeout 30 "$TREE/dsh-gui" --port "$DECOY_PORT" > "$SCRATCH/conflict.out" 2>&1
  conflict_status=$?
  set -e
  if [ "$conflict_status" -ne 0 ] && grep -q "Port $DECOY_PORT is already in use" "$SCRATCH/conflict.out"; then
    pass "the launcher refuses a busy port owned by another DSH_HOME"
  else
    fail "the busy-port launch did not fail with the port-in-use message (status $conflict_status)"
  fi
  if kill -0 "$DECOY_PID" 2>/dev/null; then pass "the other DSH_HOME's server was not stopped"
  else fail "the busy-port launch stopped another DSH_HOME's server"; fi
else
  fail "the decoy server did not start on port $DECOY_PORT"
fi
kill "$DECOY_PID" 2>/dev/null || true
wait "$DECOY_PID" 2>/dev/null || true
DECOY_PID=""

# ---- named test instance gets its own profile ---------------------------
INSTANCE_PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
cp -a "$TREE/dsh-home" "$SCRATCH/home-instance"
set +e
DSH_HOME="$SCRATCH/home-instance" DSH_GUI_BROWSER="$STUB" \
  STUB_ARGS="$SCRATCH/instance-args.txt" STUB_CODE="$SCRATCH/instance-http.txt" \
  STUB_JAR="$SCRATCH/instance-cookies.txt" \
  timeout 120 "$TREE/dsh-gui" --instance smoke --port "$INSTANCE_PORT" \
  > "$SCRATCH/launcher-instance.out" 2>&1
instance_status=$?
set -e
if [ "$instance_status" -eq 0 ]; then pass "--instance launches and exits cleanly"
else fail "--instance exited with status $instance_status"; fi
if grep -Fx -- "$SCRATCH/home-instance/browser-profiles/smoke" "$SCRATCH/instance-args.txt" > /dev/null 2>&1; then
  pass "--instance uses the named browser profile"
else fail "--instance did not pass browser-profiles/smoke as the browser profile"; fi
if grep -q "\[instance smoke\]" "$SCRATCH/home-instance/gui.log" 2>/dev/null; then
  pass "--instance marks its log and server command line"
else fail "--instance did not mark gui.log"; fi

# ---- settings land where they take effect ------------------------------
# dsh reads dsh-home/cordis.patch.yml (the TOP of the home) as a layer that
# outranks the profile's own patch, so the shipped profile must live under
# dsh-home/profiles/web/ and nothing may sit at the top.
if [ -e "$SCRATCH/home/cordis.patch.yml" ]; then fail "dsh-home/cordis.patch.yml exists: it outranks every profile-layer setting"
else pass "no patch file at the top of dsh-home"; fi
dump() { DSH_HOME="$SCRATCH/home" "$TREE/node/bin/node" "$TREE/app/lib/bin.js" --profile web --dump-config 2> "$SCRATCH/dump.err"; }
dump > "$SCRATCH/before.yml"
if grep -q "provider: slr-runtime" "$SCRATCH/before.yml"; then pass "the shipped SLR Runtime provider is configured"
else fail "the shipped SLR Runtime provider is not in the effective config"; fi

# What the Settings UI does when the user picks another default model.
sed -i '/^- id: agent-default-model$/,/^- id:/{s|^[[:space:]]*model: .*$|    model: USER-PICKED.gguf|}' \
  "$SCRATCH/home/profiles/web/cordis.patch.yml"
dump > "$SCRATCH/after.yml"
if grep -A6 '^- id: agent-default-model$' "$SCRATCH/after.yml" | grep -q "model: USER-PICKED.gguf"; then
  pass "a default-model change in the profile layer is the effective one"
else
  fail "the profile-layer default model was overridden -- effective: $(grep -A6 '^- id: agent-default-model$' "$SCRATCH/after.yml" | grep 'model:' | head -1)"
fi

if [ "$failures" -eq 0 ]; then echo "smoke-linux: $TREE passed every check"
else echo "smoke-linux: $TREE FAILED $failures check(s)" >&2; fi
exit "$((failures > 0))"
