#!/bin/sh
# Copies the checkout, mounted read-only at /src, into the container and runs the command there.
set -e
tar -C /src --exclude=./node_modules --exclude=./.claude --exclude=./.DS_Store -cf - . | tar -C /work -xf -
cp -R /deps/node_modules /work/node_modules
cd /work
exec "$@"
