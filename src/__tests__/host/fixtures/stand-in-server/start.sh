#!/bin/sh
# The stand-in's start. With a number of seconds in /data/slow-start, a
# shell stays the container's first process that long before the server
# takes over, as in the real image, whose start is a chain of shell scripts
# before its server runner: as the first process, it drops the stop signal
# (#121). Without that file, the server takes over at once.
if [ -f /data/slow-start ]; then
  sleep "$(cat /data/slow-start)"
fi
exec node /server.mjs
