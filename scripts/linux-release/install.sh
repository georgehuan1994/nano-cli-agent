#!/bin/sh
set -eu
bundle=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
exec "$bundle/app/node" "$bundle/install.mjs" "$@"
