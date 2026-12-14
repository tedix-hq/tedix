/**
 * Standing machine grants: the machine's owner makes and revokes them, an
 * organization owner or admin may also revoke them, and the machine queue
 * asks here whether one covers a tedi's call.
 */

import {
	type MachineToolGrant,
	machineGrantCovers,
	machineGrantRule,
} from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machines";
import { listActiveMachineToolGrantsFor } from "@tedix/db/queries/machine-grants";
import type { MachineToolGrantRow } from "@tedix/db/schema/machines";
import type { BaseContext } from "../rpc/orpc";
import { machineOwner } from "./machine-owner";

type Deps = Pick<BaseContext, "db">;

export function toMachineToolGrant(
	row: MachineToolGrantRow,
	at = new Date().toISOString(),
): MachineToolGrant {
	return {
		grantId: row.id,
		machine: row.machineName,
		tediId: row.granteeId,
		tool: row.tool,
		command: row.command,
		folder: row.folder,
		rule: machineGrantRule(row),
		grantedBy: row.grantedBy,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		revokedAt: row.revokedAt,
		active: row.revokedAt === null && row.expiresAt > at,
	};
}

/**
 * The approval an active grant gives this tedi's checked call, or undefined.
 * A grant counts only while the one who made it still owns the machine.
 */
export async function machineGrantApproval(
	deps: Deps,
	params: {
		orgId: string;
		tediId: string;
		machineName: string;
		tool: string;
		input: MachineToolInput;
	},
) {
	const at = new Date().toISOString();
	const grants = await listActiveMachineToolGrantsFor(deps.db, {
		orgId: params.orgId,
		machineName: params.machineName,
		grantee: { type: "tedi", id: params.tediId },
		at,
	});
	const covering = grants.filter((grant) =>
		machineGrantCovers(grant, params.tool, params.input),
	);
	if (covering.length === 0) return undefined;
	const owner = await machineOwner(deps, params.orgId, params.machineName);
	const grant = covering.find((candidate) => candidate.grantedBy === owner?.id);
	if (!owner || !grant) return undefined;
	return {
		approverId: owner.id,
		approvedAt: grant.createdAt,
		kind: "durable_grant" as const,
		singleUse: false,
		policy: { ruleId: `machine_grant:${grant.id}` },
	};
}
