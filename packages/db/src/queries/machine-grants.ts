/**
 * Standing machine grants of one organization. A grant is active while it is
 * not revoked and `expiresAt` lies after the time asked about.
 */

import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	machineToolGrants as schemaMachineToolGrants,
	type MachineToolCallRequesterType,
	type MachineToolGrantRow,
} from "../schema/machines";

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
	const grants = coreTable(db, schemaMachineToolGrants);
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
	const grants = coreTable(db, schemaMachineToolGrants);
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
	const grants = coreTable(db, schemaMachineToolGrants);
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
	const grants = coreTable(db, schemaMachineToolGrants);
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
		revokedBy: string;
		at: string;
	},
): Promise<MachineToolGrantRow[]> {
	const grants = coreTable(db, schemaMachineToolGrants);
	return db
		.update(grants)
		.set({ revokedAt: params.at, revokedBy: params.revokedBy })
		.where(
			and(
				eq(grants.orgId, params.orgId),
				params.assignmentId
					? eq(grants.assignmentId, params.assignmentId)
					: eq(grants.id, params.id),
				isNull(grants.revokedAt),
			),
		)
		.returning();
}
