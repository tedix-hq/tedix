import { lte } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { machineToolPolls as polls } from "../../schema-pg/tables/external-agents";

/** Note that a machine's runner reached the queue, at most once a minute. */
function buildRecordPollStatement(
	db: DbQueryClient,
	params: { orgId: string; machineName: string },
	at: string,
) {
	return db
		.insert(polls)
		.values({
			orgId: params.orgId,
			machineName: params.machineName.toLowerCase(),
			lastPolledAt: at,
		})
		.onConflictDoUpdate({
			target: [polls.orgId, polls.machineName],
			set: { lastPolledAt: at },
			setWhere: lte(
				polls.lastPolledAt,
				new Date(Date.parse(at) - 60_000).toISOString(),
			),
		});
}

export async function recordMachineToolPoll(
	db: DbQueryClient,
	params: { orgId: string; machineName: string; at?: string },
) {
	await buildRecordPollStatement(
		db,
		params,
		params.at ?? new Date().toISOString(),
	);
}
