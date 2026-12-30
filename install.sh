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

VERSION=2.0.4
BASE="https://github.com/shayann07/antigravity-computer-use/releases/download/v$VERSION"

fail() { echo "$1" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || fail "This installer is for macOS. On Windows, follow the Install section of the README."

# A Terminal running under Rosetta reports x86_64 on Apple silicon, so ask the
# hardware rather than the current process.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then
  ARCH=macos-arm64
  EXPECTED=35a1fb2c4116b56a65708d2512f2cfb65919ea832c474d83385a69a832d5505f
else
  case "$(uname -m)" in
    x86_64) ARCH=macos-x64; EXPECTED=864e5e921ebe9baf19d2a57b263adf5dc2c40dcdbe8002fcc28052504c2b245a ;;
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
# NAMED: the installer is told this folder (pointer or --target); only then
# does a newer installer hold its idle controller (installHoldingController).
NAMED=
if pointed=$(plutil -extract target raw -o - "$POINTER" 2>/dev/null) && [ -n "$pointed" ]; then
  case "$pointed" in /*) TARGET=$pointed; NAMED=1 ;; esac
fi
# The first --target wins, as in install.mjs.
previous=; chosen=
for option in "$@"; do
  [ "$previous" = --target ] && [ -z "$chosen" ] && TARGET=$option && chosen=1 && NAMED=1
  previous=$option
done
case "$TARGET" in /*) ;; *) fail "Give --target as an absolute path. Nothing was installed." ;; esac
while [ "$TARGET" != / ] && [ "${TARGET%/}" != "$TARGET" ]; do TARGET=${TARGET%/}; done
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
# Runs a controller call with a time limit: a hung controller would otherwise
# hold each call for its 100 s request timeout (seen: 213 s, then a wrong answer).
bounded() {
  limit=$1; shift
  "$@" 2>/dev/null &
  call=$!
  ( sleep "$limit"; kill "$call" 2>/dev/null ) >/dev/null 2>&1 &
  timer=$!
  code=0; wait "$call" 2>/dev/null || code=$?
  kill "$timer" 2>/dev/null || true
  wait "$timer" 2>/dev/null || true
  return "$code"
}
# No answer within the limit, or a code that means nothing answered.
no_answer() { [ -z "$1" ] || printf '%s' "$1" | grep -Eq '"code": *"(request_timeout|session_unavailable|session_unresponsive|session_disconnected)"'; }
# The controller accepts shutdown (server/desktop-service.mjs) and the installer
# closes it itself (scripts/controller-hold.mjs): status answered, no task is
# open, it is idle or stopped, no app is approved and no Stop is unconfirmed.
# Parsed by the install's own node, so a reply with or without spaces works.
idle_closable() {
  printf '%s' "$1" | "$lnode" -e '
    let text="";process.stdin.on("data",d=>text+=d).on("end",()=>{
      let r;try{r=JSON.parse(text.trim().split("\n").pop());}catch{process.exit(1);}
      const halted=["guardian_stop_unconfirmed","stop_persistence_failed","guard_persistence_failed"];
      process.exit(r&&r.ok===true&&r.task_open===false&&["idle","stopped"].includes(r.state)&&!(r.approved_apps||[]).length&&!halted.includes(r.control_reason)?0:1);
    });' 2>/dev/null
}
clear_halted_controller() {
  # Any launcher of this install reaches the same controller: the global one,
  # else a workspace-scoped one (cu-<scope>.mjs beside cu-<scope>-node).
  lnode=""; launcher=""
  if [ -x "$TARGET/cu-node" ] && [ -f "$TARGET/cu.mjs" ]; then
    lnode="$TARGET/cu-node"; launcher="$TARGET/cu.mjs"
  else
    for f in "$TARGET"/cu-*.mjs; do
      [ -f "$f" ] && [ -x "${f%.mjs}-node" ] || continue
      lnode="${f%.mjs}-node"; launcher="$f"; break
    done
  fi
  [ -n "$launcher" ] || return 0
  # A newer installer (install.command) closes an idle controller itself and
  # holds it off while it installs, because the App sidecar now restarts the
  # controller after every exit. Released bundles up to 2.0.3 refuse a live
  # idle controller instead, so for them this rescue still shuts it down once.
  # The installer holds only through the global launcher (cu.mjs) of a folder
  # it is told (controller-hold.mjs, installHoldingController); otherwise it
  # would refuse too, so the rescue shuts it down once as well.
  holds_idle=
  if [ -n "$NAMED" ] && [ "$launcher" = "$TARGET/cu.mjs" ] && grep -q installHoldingController ./macos-bundle/scripts/install.mjs 2>/dev/null; then holds_idle=1; fi
  # Only closures of a halted controller count toward "keeps restarting". The
  # App restarts its sidecar after every exit, and a standby sidecar `serve`
  # (waiting while another controller runs) also matches install_pids, so a
  # fresh controller appearing after a closure is expected, not a failure.
  rounds=0
  while pid=$(controller_pid); do
    # An update that is applying owns this folder; never close it midway.
    if install_pids_matching 'scripts/update.mjs' | grep -q .; then
      fail "An update of $TARGET is running. Wait for it to finish, then run this installer again. Nothing was installed."
    fi
    status=$(bounded 15 "$lnode" "$launcher" status || true)
    # A controller the App started right after a closure may not answer yet;
    # give it a moment before taking it for a hung one.
    tries=0
    while [ "$rounds" -gt 0 ] && [ "$tries" -lt 5 ] && no_answer "$status"; do
      sleep 2; tries=$((tries + 1))
      pid=$(controller_pid) || return 0
      status=$(bounded 15 "$lnode" "$launcher" status || true)
    done
    # An idle controller with no task: the installer closes it and holds it.
    if [ -n "$holds_idle" ] && idle_closable "$status"; then return 0; fi
    # Otherwise ask it to shut down normally (an idle controller under an older
    # installer, or one that lost its storage lease, accepts this).
    bounded 15 "$lnode" "$launcher" shutdown >/dev/null || true
    # A controller that accepted shutdown can take a moment to exit. It did
    # not halt, so a controller started after it is the installer's to handle.
    waited=0
    while kill -0 "$pid" 2>/dev/null && [ "$waited" -lt 5 ]; do sleep 1; waited=$((waited + 1)); done
    kill -0 "$pid" 2>/dev/null || return 0
    status=$(bounded 15 "$lnode" "$launcher" status || true)
    run="\"$lnode\" \"$launcher\""
    # After a restart the service starts again only when something starts it:
    # Antigravity's App sidecar when it is enabled, otherwise ready. ready also
    # waits for the sidecar's controller, so the same steps work either way;
    # the new controller then ends the leftover task with end, without a token.
    after_restart="If the service does not answer, restart the Mac, open Antigravity (its App sidecar starts the service) or run $run ready, then run $run end, then this installer again."
    if printf '%s' "$status" | grep -Eq '"state": *"stopped"'; then
      # A stopped task is the owner's to end, through the controller's own
      # End: a recovered task takes end without a token, and a new ready ends
      # one the human stopped. Neither needs the old agent's token.
      how="has stopped"; why="has stopped and no longer answers end or shutdown"
      next="Run $run end. If it answers task_owned (even though it says to wait for the owner), run $run ready, then $run end --task followed by the task_token that ready printed. Then run this installer again. $after_restart"
    elif no_answer "$status"; then
      # No answer within the limit: the controller is hung. Restarting ends it.
      how="does not answer"; why="does not answer and holds no task that sent input"
      next="Restart the Mac, open Antigravity (its App sidecar starts the service) or run $run ready, then run $run end, then this installer again."
    elif ! printf '%s' "$status" | grep -Eq '"ok": *true'; then
      fail "The desktop service in $TARGET could not be checked. Run $run status and $run diagnostics, then run this installer again. Nothing was installed."
    else
      fail "A task is still running in $TARGET. Let it finish (or press Stop on the control bar), then run this installer again. Nothing was installed."
    fi
    # With a task open, live native controls can still confirm its End: that
    # is the owner's job. With none open, idle controls hold nothing.
    task="$TARGET/data/task-state.json"
    open=$(plutil -extract open raw -o - "$task" 2>/dev/null || { [ -f "$task" ] && echo unknown || echo false; })
    if [ "$open" != false ] && install_pids_matching 'AxonHost --guardian' | grep -q .; then
      fail "The desktop service in $TARGET $how and its native controls are still running. $next Nothing was installed."
    fi
    # Only a task that never sent input is closed here; after input, whether a
    # key or button is still held is unknown, so its records stay as they are.
    if [ "$open" != false ] && [ "$(plutil -extract dispatched raw -o - "$task" 2>/dev/null || echo unknown)" != false ]; then
      fail "The desktop service in $TARGET $how, and its task had sent input, so this installer leaves it to the controller. $next Nothing was installed or moved."
    fi
    rounds=$((rounds + 1))
    [ "$rounds" -le 5 ] || fail "The desktop service at $TARGET keeps restarting. Nothing was installed."
    echo "The desktop service in $TARGET $why; closing it."
    # Read the task state again just before closing: a task may have started.
    if [ "$(plutil -extract open raw -o - "$task" 2>/dev/null || { [ -f "$task" ] && echo unknown || echo false; })" != "$open" ]; then
      fail "A task started in $TARGET while this installer was checking. Let it finish, then run this installer again. Nothing was installed."
    fi
    # This includes a standby App sidecar `serve` waiting for this controller
    # to go; closing it is harmless, because the App starts it again.
    pids=$(install_pids)
    # shellcheck disable=SC2086
    [ -z "$pids" ] || kill -TERM $pids 2>/dev/null || true
    # Wait only for these processes: Antigravity may already have started a
    # new controller, which the next round of this loop checks.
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
    # The App sidecar starts a fresh controller within seconds; the next round
    # leaves it to the installer when it is idle.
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
  echo "only you can approve these. Give the app that starts Computer Use (Antigravity, or"
  echo "Terminal) the same permissions, then quit and reopen it: macOS checks that app too."
  echo "The setup files stay in $STAGE/macos-bundle."
  ./macos-bundle/Setup.Mac.Permissions.command
fi
echo "In Antigravity, type /computer-use and describe your task."
for option in "$@"; do
  if [ "$option" = --also-codex ]; then echo 'In Codex, invoke $antigravity-computer-use.'; fi
done
