/**
 * Standing machine grants: the machine's owner makes and revokes them, an
 * organization owner or admin may also revoke them, and the machine queue
 * asks here whether one covers a tedi's call.
 */

import {
	type MachineToolGrant,
	machineGrantCommandParts,
	machineGrantCovers,
	machineGrantRule,
} from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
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
		...(row.assignmentId && row.profileRevision
			? {
					assignmentId: row.assignmentId,
					profileRevision: row.profileRevision,
				}
			: {}),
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
 * The approval active grants give this tedi's checked call, or undefined.
 * A grant counts only while the one who made it still owns the machine. A
 * combined check such as `cd <folder> && pwd && git status --short` needs
 * such a grant for each of its commands; any other command leaves the whole
 * call to the usual review.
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
	if (grants.length === 0) return undefined;
	const owner = await machineOwner(deps, params.orgId, params.machineName);
	if (!owner) return undefined;
	const owned = grants.filter((grant) => grant.grantedBy === owner.id);
	const cover = (input: MachineToolInput, candidates = owned) =>
		candidates.find((grant) => machineGrantCovers(grant, params.tool, input));
	const single = cover(params.input);
	const parts =
		single ||
		params.tool !== "run_command" ||
		typeof params.input.command !== "string"
			? undefined
			: machineGrantCommandParts(params.input.command);
	// A separate grant could change the working folder in mid-command. A
	// folder-scoped profile only covers a chain made entirely of its checks.
	const scopedChecks = owned.filter(
		(grant) => grant.assignmentId && grant.folder !== null,
	);
	const candidates =
		parts &&
		scopedChecks.length &&
		!parts.every((command) => cover({ ...params.input, command }, scopedChecks))
			? owned.filter((grant) => !grant.assignmentId || grant.folder === null)
			: owned;
	const used = single
		? [single]
		: parts?.map((command) => cover({ ...params.input, command }, candidates));
	if (
		!used?.every((grant): grant is MachineToolGrantRow => grant !== undefined)
	)
		return undefined;
	const distinct = [...new Set(used)];
	return {
		approverId: owner.id,
		approvedAt: distinct
			.map((grant) => grant.createdAt)
			.sort()
			.at(-1)!,
		kind: "durable_grant" as const,
		singleUse: false,
		policy: {
			ruleId: `machine_grant:${distinct.map((grant) => grant.id).join(",")}`,
		},
	};
}
