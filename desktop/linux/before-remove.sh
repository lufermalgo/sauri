#!/bin/sh
# dpkg prerm: on removal (not on upgrade) take Sauri's port block back from the reserved list, leaving every other
# package's reservation in place (D-010). It runs before the files go, so the helper is still there.
case "$1" in
  remove|purge|deconfigure) sh /opt/Sauri/resources/linux/reserved-ports.sh uninstall || true ;;
esac
exit 0
