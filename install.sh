#!/bin/sh
# Installs Antigravity Computer Use on macOS.
#
# Downloads the release archive for this Mac (Apple silicon or Intel), checks
# its SHA-256 against the digest pinned here and stops if it differs,
# installs the global /computer-use skill with background startup, then opens
# the permission setup, where you grant Accessibility and Screen Recording.
#
#   curl -fsSLO https://raw.githubusercontent.com/shayann07/antigravity-computer-use/main/install.sh && sh install.sh
#
# Download first, then run: with `curl ... | sh` a failed download (a 404) runs
# an empty script and still exits 0, so nothing looks wrong.
# Options after `sh install.sh` go to install.command, for example:
#   sh install.sh --permission-mode host-managed
set -eu

VERSION=2.0.3
BASE="https://github.com/shayann07/antigravity-computer-use/releases/download/v$VERSION"

fail() { echo "$1" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || fail "This installer is for macOS. On Windows, follow the Install section of the README."

# A Terminal running under Rosetta reports x86_64 on Apple silicon, so ask the
# hardware rather than the current process.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
  ARCH=macos-arm64
  EXPECTED=12a012ad4f019ca5e83bcf5654700cfa815f9f5cf22ddd056b462875cef10e2f
else
  case "$(uname -m)" in
    x86_64) ARCH=macos-x64; EXPECTED=3461723cd11420cd02fc412f732f859438de8aa1decd7d44244b59259568403c ;;
    *) fail "Unsupported Mac architecture: $(uname -m)" ;;
  esac
fi

ARCHIVE="AntigravityComputerUse-$VERSION-$ARCH.tar.gz"
CACHE="$HOME/Library/Caches/AntigravityComputerUse"
mkdir -p "$CACHE"
# Each run gets its own private folder, so a second installer running at the
# same time cannot delete this one's verified archive (#140). Folders from
# runs more than a day old are removed; a running install is never that old.
find "$CACHE" -maxdepth 1 -type d -name 'install-*' -mtime +1 -exec rm -rf {} + 2>/dev/null || true
STAGE=$(mktemp -d "$CACHE/install-$VERSION-$ARCH.XXXXXX") || fail "Could not create a private staging folder. Nothing was installed."
chmod 700 "$STAGE"
cd "$STAGE"

echo "Downloading $ARCHIVE..."
curl -fsSL --proto '=https' --tlsv1.2 -o "$ARCHIVE" "$BASE/$ARCHIVE" || fail "Download failed. Nothing was installed."
ACTUAL=$(shasum -a 256 "$ARCHIVE" | awk '{ print $1 }')
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] || fail "SHA-256 check failed for $ARCHIVE. Nothing was installed."
echo "SHA-256 verified."

tar -xzf "$ARCHIVE"

# The install folder, chosen as install.mjs chooses it: --target if given,
# else the folder the global skill already points at, else the default.
# A Mac set up with --target once keeps updating there, so the rescue below
# must look at that folder, not the default one.
TARGET="$HOME/Library/Application Support/AntigravityComputerUse"
POINTER="$HOME/.gemini/config/skills/computer-use/deployment.json"
if pointed=$(plutil -extract target raw -o - "$POINTER" 2>/dev/null) && [ -n "$pointed" ]; then
  case "$pointed" in /*) TARGET=$pointed ;; esac
fi
previous=
for option in "$@"; do
  [ "$previous" = --target ] && TARGET=$option
  previous=$option
done
# macOS keeps Accessibility and Screen Recording grants for a helper whose
# designated requirement is unchanged. Compare the helper this install used
# with the new one; any difference, or no previous helper, opens the setup.
designated() { codesign -d -r- "$1" 2>&1 | grep '^designated =>' || true; }
PREVIOUS_RELEASE=$(plutil -extract global.release raw -o - "$TARGET/deployments.json" 2>/dev/null || true)
SAME_SIGNER=
if [ -n "$PREVIOUS_RELEASE" ] && [ -d "$PREVIOUS_RELEASE/bin/AxonHost.app" ]; then
  previous_requirement=$(designated "$PREVIOUS_RELEASE/bin/AxonHost.app")
  [ -n "$previous_requirement" ] && [ "$previous_requirement" = "$(designated ./macos-bundle/bin/AxonHost.app)" ] && SAME_SIGNER=1
fi

# A controller that halted (native controls exited, or Stop could not be
# confirmed) refuses end, shutdown and stop, ignores SIGTERM and survives an
# Antigravity restart, so the installer below would refuse forever. Clear it
# here, but only a controller of this install that has already stopped: input
# is halted, so stopping its processes cannot cut off a running action. Its
# Stop and task records are moved aside, never deleted.
controller_pid() {
  pid=$(plutil -extract pid raw -o - "$TARGET/data/desktop-session.json" 2>/dev/null) || return 1
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  # Only this install's controller: its command runs from $TARGET/releases/.
  ps -o command= -p "$pid" 2>/dev/null | grep -Fq -- "$TARGET/releases/" || return 1
  echo "$pid"
}
# Matched as plain text through the environment, so this pipeline never
# matches itself and a path with spaces or regex characters still works.
install_pids() { ps -axo pid=,command= | MATCH="$TARGET/releases/" awk 'index($0, ENVIRON["MATCH"]) { print $1 }'; }
install_pids_matching() { ps -axo pid=,command= | MATCH="$TARGET/releases/" WANT="$1" awk 'index($0, ENVIRON["MATCH"]) && index($0, ENVIRON["WANT"]) { print $1 }'; }
clear_halted_controller() {
  [ -x "$TARGET/cu-node" ] && [ -f "$TARGET/cu.mjs" ] || return 0
  rounds=0
  while pid=$(controller_pid); do
    rounds=$((rounds + 1))
    [ "$rounds" -le 5 ] || fail "The desktop service at $TARGET keeps restarting. Nothing was installed."
    # An idle controller shuts down normally.
    "$TARGET/cu-node" "$TARGET/cu.mjs" shutdown >/dev/null 2>&1 || true
    sleep 1
    kill -0 "$pid" 2>/dev/null || continue
    status=$("$TARGET/cu-node" "$TARGET/cu.mjs" status 2>/dev/null || true)
    if ! printf '%s' "$status" | grep -Eq '"state": *"stopped"|"code": *"(session_unresponsive|service_ownership_lost)"'; then
      fail "A task is still running in $TARGET. Let it finish (or press Stop on the control bar), then run this installer again. Nothing was installed."
    fi
    # A stopped task is the owner's to end, through the controller's own End:
    # a recovered task takes end without a token, and a new ready ends one the
    # human stopped. Neither needs the old agent's token.
    run="\"$TARGET/cu-node\" \"$TARGET/cu.mjs\""
    next="Run $run end. If it answers task_owned (even though it says to wait for the owner), run $run ready, then $run end --task followed by the task_token that ready printed. Then run this installer again. If the controller does not answer at all, restart the Mac first."
    # Live native controls can still confirm an End: that is the owner's job.
    if install_pids_matching 'AxonHost --guardian' | grep -q .; then
      fail "A stopped task in $TARGET still holds the native controls. $next Nothing was installed."
    fi
    # Only a task that never sent input is closed here; after input, whether a
    # key or button is still held is unknown, so its records stay as they are.
    task="$TARGET/data/task-state.json"
    if [ -f "$task" ] && [ "$(plutil -extract open raw -o - "$task" 2>/dev/null || echo unknown)" != false ] \
      && [ "$(plutil -extract dispatched raw -o - "$task" 2>/dev/null || echo unknown)" != false ]; then
      fail "The stopped task in $TARGET had sent input, so this installer leaves it to the controller. $next Nothing was installed or moved."
    fi
    echo "The desktop service in $TARGET has stopped and no longer answers end or shutdown; closing it."
    pids=$(install_pids)
    # shellcheck disable=SC2086
    [ -z "$pids" ] || kill -TERM $pids 2>/dev/null || true
    # Wait only for these processes: Antigravity may already have started a
    # new controller, which the next round of this loop handles.
    alive() { for p in $pids; do kill -0 "$p" 2>/dev/null && return 0; done; return 1; }
    waited=0
    while alive && [ "$waited" -lt 5 ]; do sleep 1; waited=$((waited + 1)); done
    # shellcheck disable=SC2086
    alive && kill -KILL $pids 2>/dev/null || true
    waited=0
    while alive && [ "$waited" -lt 5 ]; do sleep 1; waited=$((waited + 1)); done
    alive && fail "Could not close the desktop service in $TARGET. Nothing was installed."
    stamp=$(date +%Y%m%d-%H%M%S)
    for name in emergency.stop emergency.stop.unconfirmed emergency.stop.context.json task-state.json; do
      [ -e "$TARGET/data/$name" ] && mv -f "$TARGET/data/$name" "$TARGET/data/$name.halted-$stamp"
    done
    owner="$HOME/.gemini/computer-use-control/desktop-task-lease/task-owner.json"
    if [ -f "$owner" ] && [ "$(plutil -extract directory raw -o - "$owner" 2>/dev/null)" = "$TARGET/data" ] \
      && ! kill -0 "$(plutil -extract pid raw -o - "$owner" 2>/dev/null || echo 0)" 2>/dev/null; then
      mv -f "$owner" "$owner.halted-$stamp"
    fi
    echo "Closed. Its Stop and task records were kept as *.halted-$stamp in $TARGET/data."
    # Antigravity may restart the old controller; the loop shuts that one down.
    sleep 2
  done
}
clear_halted_controller

for option in "$@"; do
  case "$option" in
    --also-codex|--also-claude-code|--skill-root)
      grep -Fq -- "$option" ./macos-bundle/scripts/install.mjs || fail "Release $VERSION does not support $option. Use a bundle that includes this option." ;;
  esac
done
./macos-bundle/install.command "$@"

echo
if [ -n "$SAME_SIGNER" ]; then
  # Same designated requirement as the helper already granted: macOS keeps
  # the grants, and opening the setup on every update only asked again.
  echo "Updated in place; the helper is signed as before, so the Mac permissions you granted still apply."
  # The installer cannot read the grants without asking for them, so it
  # names the installed setup rather than the staging copy, which is removed.
  installed=$(plutil -extract global.release raw -o - "$TARGET/deployments.json" 2>/dev/null || echo "$STAGE/macos-bundle")
  echo "If Computer Use reports mac_permissions_required, run \"$installed/Setup.Mac.Permissions.command\""
else
  echo "Opening the permission setup. Grant Accessibility and Screen Recording when macOS asks;"
  echo "only you can approve these. The setup files stay in $STAGE/macos-bundle."
  ./macos-bundle/Setup.Mac.Permissions.command
fi
echo "In Antigravity, type /computer-use and describe your task."
for option in "$@"; do
  if [ "$option" = --also-codex ]; then echo 'In Codex, invoke $antigravity-computer-use.'; fi
done
