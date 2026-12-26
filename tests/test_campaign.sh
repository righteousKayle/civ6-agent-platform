#!/bin/bash
set -eu
cd "$(dirname "$0")/../xiaowen/server"
password="$(openssl rand -hex 18)"
cid="$(docker run --pull=never --rm -d --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=xw_smoke -p 127.0.0.1::5432 postgres:16-alpine)"
trap 'docker stop -t 2 "$cid" >/dev/null' EXIT
for i in {1..40}; do
   if docker exec "$cid" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
   sleep 0.25
done
port=$(docker port "$cid" 5432/tcp | cut -d: -f2)
export DATABASE_URL="postgresql://postgres:$password@127.0.0.1:$port/xw_smoke"
export XIAOWEN_AUTO_LEARN=false
node --import tsx src/scripts/testCampaign.ts
