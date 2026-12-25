/**
 * Standing machine grants: the machine's owner makes and revokes them, an
 * organization owner or admin may also revoke them, and the machine queue
 * asks here whether one covers a tedi's call.
 */

import {
	MACHINE_ATTEMPT_ISOLATION,
	MACHINE_CHECKOUT_ISOLATION,
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	MACHINE_ISOLATED_COMMAND_GRANT,
	type MachineToolGrant,
	machineGrantCommandParts,
	machineGrantCovers,
	machineGrantRule,
} from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { isMachineCommandControl } from "@tedix/api-contract/schemas/machine-tool-names";
import { listActiveMachineToolGrantsFor } from "@tedix/db/queries/machine-grants";
import type { MachineToolGrantRow } from "@tedix/db/schema/machines";
import type { BaseContext } from "../rpc/orpc";
import { attemptCheckoutCovers } from "./machine-attempt-checkout";
import { machineOwner } from "./machine-owner";

type Deps = Pick<BaseContext, "db">;

export function toMachineToolGrant(
	row: MachineToolGrantRow,
	at = new Date().toISOString(),
): MachineToolGrant {
	const tool =
		row.tool === MACHINE_ISOLATED_COMMAND_GRANT ? "run_command" : row.tool;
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
		tool,
		command: row.command,
		folder: row.folder,
		rule: machineGrantRule({ ...row, tool }),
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
 * call to the usual review. Where no other grant covers the call, the owner's
 * own-checkout switch may, for a live Attempt of this tedi.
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
	const ordinary = owned.filter(
		(grant) => grant.tool !== MACHINE_ISOLATED_COMMAND_GRANT,
	);
	const cover = (input: MachineToolInput, candidates = ordinary) =>
		candidates.find(
			(grant) =>
				grant.tool !== MACHINE_ISOLATED_COMMAND_GRANT &&
				machineGrantCovers({ ...grant, tool: grant.tool }, params.tool, input),
		);
	const command = params.input.command;
	const commandParts =
		params.tool === "run_command" && typeof command === "string"
			? (machineGrantCommandParts(command) ?? [command.trim()])
			: [];
	const isolated = owned.filter(
		(grant) =>
			grant.tool === MACHINE_ISOLATED_COMMAND_GRANT &&
			grant.assignmentId &&
			grant.folder !== null &&
			grant.folder === params.input.folder,
	);
	// Each exact command must come from the same owner assignment.
	const isolatedUsed = commandParts.length
		? isolated
				.map((grant) =>
					commandParts.map((part) =>
						isolated.find(
							(candidate) =>
								candidate.assignmentId === grant.assignmentId &&
								candidate.command === part,
						),
					),
				)
				.find((matches) => matches.every((grant) => grant !== undefined))
		: undefined;
	const single = cover(params.input);
	const parts =
		single ||
		params.tool !== "run_command" ||
		typeof params.input.command !== "string"
			? undefined
			: machineGrantCommandParts(params.input.command);
	// A separate grant could change the working folder in mid-command. A
	// folder-scoped profile only covers a chain made entirely of its checks.
	const scopedChecks = ordinary.filter(
		(grant) => grant.assignmentId && grant.folder !== null,
	);
	const candidates =
		parts &&
		scopedChecks.length &&
		!parts.every((command) => cover({ ...params.input, command }, scopedChecks))
			? ordinary.filter((grant) => !grant.assignmentId || grant.folder === null)
			: ordinary;
	const used =
		isolatedUsed ??
		(single
			? [single]
			: parts?.map((command) =>
					cover({ ...params.input, command }, candidates),
				));
	if (
		!used?.every((grant): grant is MachineToolGrantRow => grant !== undefined)
	) {
		const own = owned.find(
			(grant) => grant.tool === MACHINE_GRANT_ATTEMPT_CHECKOUT,
		);
		if (!own) return undefined;
		// The queue checks that the tedi reads or stops only its own command.
		const control = isMachineCommandControl(params.tool);
		if (!control && !(await attemptCheckoutCovers(deps.db, { ...params, at })))
			return undefined;
		return {
			approverId: owner.id,
			approvedAt: own.createdAt,
			kind: "durable_grant" as const,
			singleUse: false,
			commandIsolation: control ? undefined : MACHINE_ATTEMPT_ISOLATION,
			policy: { ruleId: `machine_grant:${own.id}` },
		};
	}
	const distinct = [...new Set(used)];
	return {
		approverId: owner.id,
		approvedAt: distinct
			.map((grant) => grant.createdAt)
			.sort()
			.at(-1)!,
		kind: "durable_grant" as const,
		singleUse: false,
		commandIsolation: isolatedUsed ? MACHINE_CHECKOUT_ISOLATION : undefined,
		policy: {
			ruleId: `machine_grant:${distinct.map((grant) => grant.id).join(",")}`,
		},
	};
}
