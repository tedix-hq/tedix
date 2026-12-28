/**
 * Standing machine grants of one organization. A grant is active while it is
 * not revoked and `expiresAt` lies after the time asked about.
 */

import { and, desc, eq, gt, gte, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { machineToolGrants as grants } from "../schema-pg/tables/external-agents";
import type { MachineToolCallRequesterType } from "../schema/machines";

type MachineToolGrantRow = typeof grants.$inferSelect;

/** The most grants one list returns. */
export const MACHINE_TOOL_GRANT_LIST_LIMIT = 200;

export type NewMachineToolGrantParams = Omit<
	MachineToolGrantRow,
	"revokedAt" | "revokedBy"
>;

/** Store all the grants in one statement, so none is stored without the rest. */
export async function createMachineToolGrants(
	db: DbQueryClient,
	params: NewMachineToolGrantParams[],
): Promise<MachineToolGrantRow[]> {
	const rows = await db
		.insert(grants)
		.values(
			params.map((grant) => ({ ...grant, revokedAt: null, revokedBy: null })),
		)
		.returning();
	if (rows.length !== params.length)
		throw new Error("Machine grants were not stored");
	const byId = new Map(rows.map((row) => [row.id, row]));
	return params.map((grant) => byId.get(grant.id) as MachineToolGrantRow);
}

/** Active grants of one grantee on one machine, whatever case the name has. */
export async function listActiveMachineToolGrantsFor(
	db: DbQueryClient,
	params: {
		orgId: string;
		machineName: string;
		grantee: { type: MachineToolCallRequesterType; id: string };
		at: string;
	},
): Promise<MachineToolGrantRow[]> {
	return db
		.select()
		.from(grants)
		.where(
			and(
				eq(grants.orgId, params.orgId),
				eq(grants.granteeType, params.grantee.type),
				eq(grants.granteeId, params.grantee.id),
				gt(grants.expiresAt, params.at),
				isNull(grants.revokedAt),
				sql`lower(${grants.machineName}) = ${params.machineName.toLowerCase()}`,
			),
		)
		.limit(MACHINE_TOOL_GRANT_LIST_LIMIT);
}

/**
 * True when a grant of this tool to this grantee on this machine was revoked
 * at `since` or later. A grant that only ran out does not count.
 */
export async function machineToolGrantRevokedSince(
	db: DbQueryClient,
	params: {
		orgId: string;
		machineName: string;
		grantee: { type: MachineToolCallRequesterType; id: string };
		tool: MachineToolGrantRow["tool"];
		since: string;
	},
): Promise<boolean> {
	const rows = await db
		.select({ id: grants.id })
		.from(grants)
		.where(
			and(
				eq(grants.orgId, params.orgId),
				eq(grants.granteeType, params.grantee.type),
				eq(grants.granteeId, params.grantee.id),
				eq(grants.tool, params.tool),
				gte(grants.revokedAt, params.since),
				sql`lower(${grants.machineName}) = ${params.machineName.toLowerCase()}`,
			),
		)
		.limit(1);
	return rows.length > 0;
}

/**
 * Grants of one organization, newest first: active ones, or also those that
 * ended after `endedSince`.
 */
export async function listMachineToolGrants(
	db: DbQueryClient,
	params: {
		orgId: string;
		at: string;
		endedSince?: string;
		granteeId?: string;
	},
): Promise<MachineToolGrantRow[]> {
	return db
		.select()
		.from(grants)
		.where(
			and(
				eq(grants.orgId, params.orgId),
				params.granteeId === undefined
					? undefined
					: eq(grants.granteeId, params.granteeId),
				params.endedSince === undefined
					? and(gt(grants.expiresAt, params.at), isNull(grants.revokedAt))
					: and(
							gt(grants.expiresAt, params.endedSince),
							or(
								isNull(grants.revokedAt),
								gt(grants.revokedAt, params.endedSince),
							),
						),
			),
		)
		.orderBy(desc(grants.createdAt))
		.limit(MACHINE_TOOL_GRANT_LIST_LIMIT);
}

export async function getMachineToolGrant(
	db: DbQueryClient,
	params: { orgId: string; id: string },
): Promise<MachineToolGrantRow | undefined> {
	const [row] = await db
		.select()
		.from(grants)
		.where(and(eq(grants.orgId, params.orgId), eq(grants.id, params.id)))
		.limit(1);
	return row;
}

/** Revoke a grant once; a second revoke leaves the first one's time. */
export async function revokeMachineToolGrant(
	db: DbQueryClient,
	params: {
		orgId: string;
		id: string;
		assignmentId?: string;
		assignedTaskSwitch?: Pick<
			MachineToolGrantRow,
			"machineName" | "granteeType" | "granteeId" | "tool"
		>;
		revokedBy: string;
		at: string;
	},
): Promise<MachineToolGrantRow[]> {
	return db
		.update(grants)
		.set({ revokedAt: params.at, revokedBy: params.revokedBy })
		.where(
			and(
				eq(grants.orgId, params.orgId),
				params.assignedTaskSwitch
					? and(
							sql`lower(${grants.machineName}) = ${params.assignedTaskSwitch.machineName.toLowerCase()}`,
							eq(grants.granteeType, params.assignedTaskSwitch.granteeType),
							eq(grants.granteeId, params.assignedTaskSwitch.granteeId),
							eq(grants.tool, params.assignedTaskSwitch.tool),
							sql`exists (select 1 from ${grants} target where target.org_id = ${params.orgId} and target.id = ${params.id} and target.revoked_at is null)`,
						)
					: params.assignmentId
						? eq(grants.assignmentId, params.assignmentId)
						: eq(grants.id, params.id),
				isNull(grants.revokedAt),
			),
		)
		.returning();
}
