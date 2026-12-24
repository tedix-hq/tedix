/**
 * Operator upgrade of one object's `session_entries` table onto its migration
 * chain (approval f6aeee6d). It runs the same `ensureSessionEntriesTables` the
 * session repo runs on first use, inside one transaction that rolls back unless
 * every row's original columns are unchanged. Returns counts only.
 */
import { createHash } from "node:crypto";
import {
	ensureSessionEntriesTables,
	openSessionEntriesStore,
	sessionEntriesPredateChain,
} from "@tedix/db/session-entries-store/store";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { isServiceBinding, secureEqual } from "@tedix/worker-kit/request-auth";

/** Fleet-scoped: names the object to address, so it needs no tedi host. */
export const SESSION_STORE_UPGRADE_PATH = "/__internal/session-store/upgrade";

export interface SessionStoreUpgrade {
	state: "no_table" | "current" | "upgraded" | "not_preserved";
	entriesBefore: number;
	entriesAfter: number;
}

type Storage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

function columnNames(storage: Storage): string[] {
	return storage.sql
		.exec<{ name: string }>("PRAGMA table_info(session_entries)")
		.toArray()
		.map((column) => column.name);
}

/** Row count and content digest over `columns`, in primary-key order. */
function fingerprint(storage: Storage, columns: string[]) {
	const hash = createHash("sha256");
	let count = 0;
	const selected = columns.map((name) => `"${name}"`).join(", ");
	for (const row of storage.sql.exec(
		`SELECT ${selected} FROM session_entries ORDER BY id`,
	)) {
		hash.update(`${JSON.stringify(columns.map((name) => row[name]))}\n`);
		count++;
	}
	return { count, digest: hash.digest("hex") };
}

class NotPreserved extends Error {}

export function upgradeSessionStore(
	storage: Storage & Parameters<typeof openSessionEntriesStore>[0],
	upgrade: typeof ensureSessionEntriesTables = ensureSessionEntriesTables,
): SessionStoreUpgrade {
	const columns = columnNames(storage);
	if (columns.length === 0)
		return { state: "no_table", entriesBefore: 0, entriesAfter: 0 };
	const db = openSessionEntriesStore(storage);
	const before = fingerprint(storage, columns);
	const unchanged = {
		entriesBefore: before.count,
		entriesAfter: before.count,
	};
	if (!sessionEntriesPredateChain(db))
		return { state: "current", ...unchanged };
	try {
		storage.transactionSync(() => {
			upgrade(db);
			const after = fingerprint(storage, columns);
			if (
				after.count !== before.count ||
				after.digest !== before.digest ||
				sessionEntriesPredateChain(db)
			)
				throw new NotPreserved();
		});
	} catch (error) {
		if (!(error instanceof NotPreserved)) throw error;
		return { state: "not_preserved", ...unchanged };
	}
	return { state: "upgraded", ...unchanged };
}

/**
 * Refuses a fleet-scoped store request without both proofs. Unlike the
 * per-tedi admin routes, a binding marker alone does not reach another
 * tenant's store.
 */
export async function refuseFleetOperatorRequest(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response | null> {
	if (
		!isServiceBinding(request.headers) ||
		!(await secureEqual(
			request.headers.get("X-Tedix-Admin-Token"),
			(env as { SECRETS_MASTER_KEY?: string }).SECRETS_MASTER_KEY,
		))
	)
		return new Response("Forbidden", { status: 403 });
	return request.method === "POST"
		? null
		: new Response("Method Not Allowed", { status: 405 });
}

/**
 * Calls the named object's upgrade method directly. An RPC call constructs the
 * object but runs no `onStart`, so it starts no agent turn or schedule.
 */
export async function handleSessionStoreUpgrade(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response> {
	const refused = await refuseFleetOperatorRequest(request, env);
	if (refused) return refused;
	const body = (await request.json().catch(() => null)) as {
		agentName?: unknown;
	} | null;
	if (typeof body?.agentName !== "string" || !body.agentName)
		return Response.json(
			{ ok: false, error: "agentName required" },
			{ status: 400 },
		);
	const stub = durableObjectStubByName(env.TEDI_AGENT, env, body.agentName);
	try {
		return Response.json({ ok: true, ...(await stub.upgradeSessionStore()) });
	} catch (error) {
		console.warn(
			JSON.stringify({
				signal: "session_store.upgrade_failed",
				error: error instanceof Error ? error.name : "unknown",
			}),
		);
		return Response.json({ ok: false }, { status: 503 });
	}
}
