#!/bin/sh
# Adds Sauri's port block to, or takes it out of, a value of net.ipv4.ip_local_reserved_ports (D-010).
#
#   reserved-ports.sh add "<current value>"      prints the value with 41750-41759 reserved as well
#   reserved-ports.sh remove "<current value>"   prints the value without 41750-41759
#   reserved-ports.sh install                    package install: merge into the running value, persist and apply
#   reserved-ports.sh uninstall                  package removal: take the block back from the running value
#
# install writes the merged value to /etc/sysctl.d/60-sauri-ports.conf (read at boot) and applies it now;
# uninstall applies the value without the block and deletes that file. SAURI_SYSCTL and SAURI_SYSCTL_DIR replace
# the sysctl binary and the folder in tests. A system that refuses the change (a container) is reported, not fatal.
#
# The kernel keeps one list for the whole system ("8080,9000-9010"), shared with other packages, so the block is
# merged into what is there and taken back alone; every other port and range stays. The output is canonical: sorted,
# overlapping or touching ranges joined, empty when nothing is reserved. Written for /bin/sh and awk (no bash).
set -eu

SAURI_FIRST=41750
SAURI_LAST=41759

KEY=net.ipv4.ip_local_reserved_ports
SYSCTL="${SAURI_SYSCTL:-/sbin/sysctl}"
SYSCTL_DIR="${SAURI_SYSCTL_DIR:-/etc/sysctl.d}"
DROP_IN="$SYSCTL_DIR/60-sauri-ports.conf"
SELF="$0"

apply() {  # apply <value>: the running kernel, now
  if ! "$SYSCTL" -q -w "$KEY=$1" >/dev/null 2>&1; then
    echo "sauri: could not set $KEY now (it applies at the next boot)" >&2
  fi
}

action="${1:-}"
case "$action" in
  add|remove) current="${2:-}" ;;
  install)
    merged="$(sh "$SELF" add "$("$SYSCTL" -n "$KEY" 2>/dev/null || true)")"
    mkdir -p "$SYSCTL_DIR"
    printf '# Sauri keeps its local ports out of the ephemeral range (managed by the sauri package).\n%s = %s\n' \
      "$KEY" "$merged" >"$DROP_IN"
    apply "$merged"
    exit 0 ;;
  uninstall)
    apply "$(sh "$SELF" remove "$("$SYSCTL" -n "$KEY" 2>/dev/null || true)")"
    rm -f "$DROP_IN"
    exit 0 ;;
  *) echo "usage: $0 add|remove <value> | install | uninstall" >&2; exit 2 ;;
esac

printf '%s\n' "$current" | awk -v action="$action" -v first="$SAURI_FIRST" -v last="$SAURI_LAST" '
  {
    gsub(/[ \t]/, "")
    count = split($0, items, ",")
    for (i = 1; i <= count; i++) {
      item = items[i]
      if (item == "") continue
      if (item !~ /^[0-9]+(-[0-9]+)?$/) { print "invalid entry: " item > "/dev/stderr"; failed = 1; exit 2 }
      dash = index(item, "-")
      lo = dash ? substr(item, 1, dash - 1) + 0 : item + 0
      hi = dash ? substr(item, dash + 1) + 0 : item + 0
      if (hi < lo) { swap = lo; lo = hi; hi = swap }
      n++; los[n] = lo; his[n] = hi
    }
  }
  END {
    if (failed) exit 2
    if (action == "add") { n++; los[n] = first; his[n] = last }
    # Sort by start (insertion sort: a handful of entries).
    for (i = 2; i <= n; i++) {
      lo = los[i]; hi = his[i]
      for (j = i - 1; j >= 1 && los[j] > lo; j--) { los[j + 1] = los[j]; his[j + 1] = his[j] }
      los[j + 1] = lo; his[j + 1] = hi
    }
    # Join overlapping or touching ranges.
    m = 0
    for (i = 1; i <= n; i++) {
      if (m > 0 && los[i] <= outhi[m] + 1) { if (his[i] > outhi[m]) outhi[m] = his[i]; continue }
      m++; outlo[m] = los[i]; outhi[m] = his[i]
    }
    out = ""
    for (i = 1; i <= m; i++) {
      lo = outlo[i]; hi = outhi[i]
      if (action == "remove") {
        # Cut [first, last] out of this range, keeping what lies on either side.
        if (hi < first || lo > last) { out = append(out, lo, hi); continue }
        if (lo < first) out = append(out, lo, first - 1)
        if (hi > last) out = append(out, last + 1, hi)
        continue
      }
      out = append(out, lo, hi)
    }
    print out
  }
  function append(text, lo, hi) {
    piece = (lo == hi) ? lo : lo "-" hi
    return text == "" ? piece : text "," piece
  }
'
