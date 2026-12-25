import { MACHINE_FINISHED_CALL_RETENTION_MS } from "@tedix/api-contract/schemas/machine-constants";
import type { OrganizationMachineCall } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { insertCall } from "./organization-machine-call-sqlite";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

const MOVE_ID = "shared-machine-calls";
const PAGE = 500;
/** The move a store has under way; calls that arrive meanwhile wait for it. */
const moves = new WeakMap<InteractionStorePilotHost, Promise<void>>();

function moved(sql: SqlStorage) {
	return (
		sql
			.exec(
				"SELECT 1 FROM machine_state_restores WHERE restore_id = ?",
				MOVE_ID,
			)
			.toArray().length > 0
	);
}

/**
 * Copy this organization's finished calls from Postgres, once. They were made
 * before the store kept its own. Calls past the 30-day retention stay behind;
 * the store would delete them. A stored call is never changed, so a move that
 * stopped halfway starts again safely.
 */
export async function moveSharedMachineCalls(
	host: InteractionStorePilotHost,
	orgId: string,
) {
	const sql = host.store(orgId);
	if (moved(sql)) return;
	const running =
		moves.get(host) ?? move(host, sql, orgId).finally(() => moves.delete(host));
	moves.set(host, running);
	await running;
}

async function move(
	host: InteractionStorePilotHost,
	sql: SqlStorage,
	orgId: string,
) {
	const { listFinishedMachineCalls } =
		await import("@tedix/db/queries/machines/tool-calls");
	const finishedAfter = new Date(
		Date.now() - MACHINE_FINISHED_CALL_RETENTION_MS,
	).toISOString();
	const total = () =>
		sql
			.exec<{ n: number }>("SELECT count(*) AS n FROM machine_tool_calls")
			.one().n;
	const before = total();
	let read = 0;
	await host.withShared(async (db) => {
		for (let afterId = ""; ;) {
			const page = await listFinishedMachineCalls(db, {
				orgId,
				finishedAfter,
				afterId,
				limit: PAGE,
			});
			host.transactionSync(() => {
				for (const { orgId: _org, ...call } of page)
					insertCall(sql, call as OrganizationMachineCall);
			});
			read += page.length;
			if (page.length < PAGE) return;
			afterId = page.at(-1)!.id;
		}
	});
	const result = { before, read, after: total() };
	sql.exec(
		"INSERT OR IGNORE INTO machine_state_restores VALUES (?, ?, ?)",
		MOVE_ID,
		"work:49d76a07-e719-4479-9acd-523ebf98278f",
		JSON.stringify(result),
	);
	console.info(
		JSON.stringify({
			event: "organization_machine_calls_moved",
			organizationId: orgId,
			...result,
		}),
	);
}
