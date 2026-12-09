#!/usr/bin/env bash
# Sauri's AppImage entry point. package-appimage.mjs fills in the glibc floor and the messages (desktop/src/locales).
# It checks, before Electron starts, what would otherwise fail as a loader or sandbox error and says it in plain words.
# It never adds --no-sandbox: without user namespaces Chrome's sandbox cannot start, and Sauri does not run unsandboxed.
set -u
shopt -u patsub_replacement 2>/dev/null || true  # bash 5.2: an "&" in a filled-in value stays an "&"

APPDIR="${APPDIR:-$(dirname "$(readlink -f "$0")")}"
NEEDED_GLIBC="@NEEDED_GLIBC@"
LANDING="https://lufermalgo.github.io/sauri/"
HELP="https://github.com/lufermalgo/sauri/issues"

case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  es*) lang=es ;;
  *) lang=en ;;
esac

# Defines msg_<lang>_<key> for each message.
@MESSAGES@

message() {  # message KEY NAME=VALUE...: the text in the person's language, with its {NAME} filled in
  local var="msg_${lang}_$1" text
  text="${!var}"
  shift
  for pair in "$@"; do
    text="${text//\{${pair%%=*}\}/${pair#*=}}"
  done
  printf '%s' "$text"
}

tell() {  # shows the text in a dialog when the desktop has a tool for it, always on stderr, then stops
  printf 'Sauri: %s\n' "$1" >&2
  if command -v zenity >/dev/null 2>&1; then
    LD_LIBRARY_PATH="" zenity --error --title=Sauri --text="$1" >/dev/null 2>&1
  elif command -v kdialog >/dev/null 2>&1; then
    LD_LIBRARY_PATH="" kdialog --title Sauri --error "$1" >/dev/null 2>&1
  elif command -v notify-send >/dev/null 2>&1; then
    LD_LIBRARY_PATH="" notify-send Sauri "$1" >/dev/null 2>&1
  fi
  exit 1
}

older() {  # older A B: true when version A is below version B
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1)" = "$1" ]
}

# 1. The C library: below the one the runtime was built against, the loader would fail with a cryptic error.
found="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
if [ -n "$found" ] && older "$found" "$NEEDED_GLIBC"; then
  tell "$(message glibc found="$found" needed="$NEEDED_GLIBC")"
fi

# 2. Chrome's sandbox needs unprivileged user namespaces (an AppImage cannot use the setuid helper). Ubuntu 24.04
#    restricts them to programs with an AppArmor profile, which only the .deb installs.
if command -v unshare >/dev/null 2>&1 && ! unshare -Ur true >/dev/null 2>&1; then
  if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then
    tell "$(message sandbox_deb url="$LANDING")"
  fi
  tell "$(message sandbox url="$HELP")"
fi

export PATH="${APPDIR}:${APPDIR}/usr/sbin${PATH:+:${PATH}}"
export XDG_DATA_DIRS="${APPDIR}/usr/share/${XDG_DATA_DIRS:+:${XDG_DATA_DIRS}}:/usr/share/gnome:/usr/local/share/:/usr/share/"
export LD_LIBRARY_PATH="${APPDIR}/usr/lib${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}"
export GSETTINGS_SCHEMA_DIR="${APPDIR}/usr/share/glib-2.0/schemas${GSETTINGS_SCHEMA_DIR:+:${GSETTINGS_SCHEMA_DIR}}"

# 3. The desktop libraries Electron links against (GTK 3, NSS, ALSA, GBM...): name the missing ones.
if command -v ldd >/dev/null 2>&1; then
  missing="$(ldd "$APPDIR/sauri" 2>/dev/null | awk '/not found/ {print $1}' | sort -u | paste -sd ',' - | sed 's/,/, /g')"
  if [ -n "$missing" ]; then
    tell "$(message libraries list="$missing")"
  fi
fi

# Mounted (FUSE), the runtime has already exec'd into this script: exec makes the AppImage's process Sauri itself.
# Run extracted (no FUSE), the runtime stays as our parent, waits, and passes no signal on: a stop sent to it would
# leave Sauri running. So AppRun stays between them, passes a stop on, and stops Sauri when the runtime goes away.
case "$APPDIR" in
  */appimage_extracted_*) ;;
  *) exec "$APPDIR/sauri" "$@" ;;
esac
parent_pid() {  # this script's parent now: /proc (field 4, after the command name), ps only where /proc is missing
  local stat
  if stat="$(cat "/proc/$$/stat" 2>/dev/null)"; then
    stat="${stat##*") "}"
    stat="${stat#* }"
    printf '%s' "${stat%% *}"
  else
    stat="$(ps -o ppid= -p "$$" 2>/dev/null)"
    printf '%s' "${stat// /}"
  fi
}
runtime="$PPID"
"$APPDIR/sauri" "$@" &
app=$!
stopped=""
stop() {
  [ -n "$stopped" ] || kill -TERM "$app" 2>/dev/null
  stopped=1
}
trap stop TERM INT HUP
while kill -0 "$app" 2>/dev/null; do
  parent="$(parent_pid)"
  [ -z "$parent" ] || [ "$parent" = "$runtime" ] || stop
  sleep 1 &
  wait "$!"
done
wait "$app"
