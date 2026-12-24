import { lt, lte } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { machineToolPolls as polls } from "../../schema-pg/core";

/** Note that a machine's runner reached the queue, at most once a minute. */
export function buildRecordPollStatement(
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

export async function acquireSharedMachineLease(
	db: DbQueryClient,
	params: { orgId: string; machineName: string; epoch: number },
): Promise<boolean> {
	const rows = await db
		.insert(polls)
		.values({
			orgId: params.orgId,
			machineName: params.machineName.toLowerCase(),
			lastPolledAt: new Date().toISOString(),
			connectionEpoch: params.epoch,
		})
		.onConflictDoUpdate({
			target: [polls.orgId, polls.machineName],
			set: { connectionEpoch: params.epoch },
			setWhere: lt(polls.connectionEpoch, params.epoch),
		})
		.returning({ epoch: polls.connectionEpoch });
	return rows.length > 0;
}
