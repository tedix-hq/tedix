#!/bin/sh
# Only staged in the test bundle. The host checks language availability.
case "$1" in
  check) printf '%s\n' '{"type":"languages","languages":{"en-US":"ready"}}' ;;
  listen) exec /usr/bin/nc 127.0.0.1 18082 ;;
  *) exit 1 ;;
esac
