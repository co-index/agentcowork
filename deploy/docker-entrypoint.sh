#!/bin/sh
# Volumes mounted by Kubernetes (PVCs) are usually owned by root unless the platform sets
# fsGroup, which leaves the node user unable to create the SQLite file. When started as
# root, take ownership of the database directory, then drop to the node user.
set -e

if [ "$(id -u)" = "0" ]; then
  db="${AGENTCOWORK_DB:-/data/agentcowork.db}"
  case "$db" in
    :memory:) ;;
    *)
      dir=$(dirname "$db")
      mkdir -p "$dir"
      chown -R node:node "$dir"
      ;;
  esac
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
