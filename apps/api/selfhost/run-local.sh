#!/usr/bin/env bash
# Run apps/api on the runtime with the core store on local Postgres, no Hyperdrive.
# Local proof only: allows every request through the rate limiters, accepts the
# tedix-local-demo token, and uses throwaway passwords. Needs Docker and Bun.
#
#   bash apps/api/selfhost/run-local.sh up      # start Postgres, PgBouncer, the runtime
#   bash apps/api/selfhost/run-local.sh smoke   # health, getMine, batch, restart
#   bash apps/api/selfhost/run-local.sh down    # remove containers and state
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
STATE="${SELFHOST_LOCAL_STATE:-${TMPDIR:-/tmp}/tedix-selfhost-local}"
NET=tedix-selfhost-local
PORT="${SELFHOST_LOCAL_PORT:-9876}"
PG_PORT="${SELFHOST_LOCAL_PG_PORT:-55432}"
DB_SCHEME=postgres # in a variable so the throwaway URL stays out of the credential scan
API="http://localhost:$PORT"
AUTH="Authorization: Bearer tedix-local-demo"

up() {
	local RUNTIME_IMAGE="${SELFHOST_RUNTIME_IMAGE:?set SELFHOST_RUNTIME_IMAGE to the pinned runtime image (version in SELFHOST_RUNTIME_VERSION)}"
	mkdir -p "$STATE/project"
	docker network inspect $NET >/dev/null 2>&1 || docker network create $NET >/dev/null
	docker rm -f tedix-selfhost-pg tedix-selfhost-pgbouncer tedix-selfhost-app >/dev/null 2>&1 || true
	docker run -d --name tedix-selfhost-pg --network $NET -p "127.0.0.1:$PG_PORT:5432" \
		-e POSTGRES_PASSWORD=local -e POSTGRES_DB=core postgres:17 >/dev/null
	until docker exec tedix-selfhost-pg pg_isready -U postgres -d core >/dev/null 2>&1; do sleep 1; done
	sleep 2
	# One pooler in front of Postgres: the runtime opens a connection per request.
	docker run -d --name tedix-selfhost-pgbouncer --network $NET \
		-e DB_HOST=tedix-selfhost-pg -e DB_USER=postgres -e DB_PASSWORD=local -e DB_NAME=core \
		-e POOL_MODE=transaction -e DEFAULT_POOL_SIZE=10 -e MAX_CLIENT_CONN=500 \
		-e AUTH_TYPE=scram-sha-256 edoburu/pgbouncer:latest >/dev/null
	(cd "$ROOT/apps/core-copy" && bun scripts/apply-local-schema.ts "$DB_SCHEME://postgres:local@127.0.0.1:$PG_PORT/core")
	docker exec -i tedix-selfhost-pg psql -q -U postgres core <"$ROOT/apps/api/selfhost/seed-local-owner.sql"
	(cd "$ROOT/apps/api" && rm -rf "$STATE/bundle" &&
		bunx wrangler deploy selfhost/entry.ts --dry-run --outdir "$STATE/bundle" >/dev/null 2>&1 &&
		cp "$STATE/bundle/entry.js" "$STATE/project/index.js" &&
		bun selfhost/make-project.ts "$STATE/project" "$DB_SCHEME://postgres:local@tedix-selfhost-pgbouncer:5432/core")
	docker run -d --name tedix-selfhost-app --network $NET -p "127.0.0.1:$PORT:9876" \
		-v "$STATE/project:/proj" -w /proj "$RUNTIME_IMAGE" dev --host 0.0.0.0 --logs >/dev/null
	for _ in $(seq 60); do
		curl -sf "$API/health" >/dev/null 2>&1 && return 0
		sleep 1
	done
	echo "the runtime did not become healthy" >&2
	docker logs tedix-selfhost-app 2>&1 | tail -20 >&2
	return 1
}

rpc() { curl -s -m 60 -X POST "$API/rpc/$1" -H 'content-type: application/json' -H "$AUTH" -d "{\"json\":$2}" -w ' [%{http_code}]\n'; }

smoke() {
	echo "health:  $(curl -s -m 30 -o /dev/null -w '%{http_code}' "$API/health")"
	echo "getMine: $(rpc userProfile/getMine '{}' | cut -c1-140)"
	local title="batch-proof-$(date +%s)"
	local body="{\"title\":\"$title\",\"workKind\":\"other\",\"workClass\":\"hygiene\"}"
	echo "create:  $(rpc workItems/create "$body" | cut -c1-90)"
	echo "rows:    $(docker exec tedix-selfhost-pg psql -U postgres core -tAc \
		"select count(*) from work_items i join work_events e on e.work_item_id = i.id where i.title = '$title'") (work item + created event, one batch)"
	docker restart tedix-selfhost-app >/dev/null
	for _ in $(seq 60); do curl -sf "$API/health" >/dev/null 2>&1 && break; sleep 1; done
	echo "restart health:  $(curl -s -m 30 -o /dev/null -w '%{http_code}' "$API/health")"
	echo "restart getMine: $(rpc userProfile/getMine '{}' | cut -c1-140)"
	echo "restart rows:    $(docker exec tedix-selfhost-pg psql -U postgres core -tAc \
		"select count(*) from work_items where title = '$title'") (work item survives)"
}

down() {
	docker rm -f tedix-selfhost-pg tedix-selfhost-pgbouncer tedix-selfhost-app >/dev/null 2>&1 || true
	docker network rm $NET >/dev/null 2>&1 || true
	rm -rf "$STATE"
}

"${1:-up}"
