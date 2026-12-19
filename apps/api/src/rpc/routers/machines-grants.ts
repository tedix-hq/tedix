import { MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS } from "@tedix/api-contract/schemas/machine-constants";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import {
	createMachineToolGrants,
	getMachineToolGrant,
	listMachineToolGrants,
	revokeMachineToolGrant,
} from "@tedix/db/queries/machine-grants";
import { listMachines } from "@tedix/db/queries/machines/reports";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toMachineToolGrant } from "../../services/machine-grants";
import { machineOwner } from "../../services/machine-owner";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { machinesOs } from "./machines-implementer";
import { requireMachineGrantRunner } from "./machines-principal";
import { verifiedActiveUserMembership } from "./work-items-principal";

/** A person signed in to their own session. Creating grants requires this identity. */
async function machineGrantPerson(context: BaseContext, orgId: string) {
	if (
		context.authType !== "user" ||
		typeof context.user?.sub !== "string" ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.browserAgentSeat
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Machine grant access requires a signed-in member",
		);
	const membership = await verifiedActiveUserMembership(context, orgId);
	return {
		id: membership.userId,
		subject: context.user.sub,
		admin: membership.role === "owner" || membership.role === "admin",
	};
}

async function machineGrantActor(
	context: BaseContext,
	orgId: string,
	tool: Parameters<typeof requireMachineGrantRunner>[2],
) {
	if (context.externalAgentPrincipalId) {
		const runner = await requireMachineGrantRunner(context, orgId, tool);
		return { type: "external_agent" as const, ...runner };
	}
	const person = await machineGrantPerson(context, orgId);
	return { type: "user" as const, ...person };
}

export const listGrantsProcedure = machinesOs.listGrants
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler lists grants only for machines the signed-in member owns, or every grant for an owner or admin",
			},
			"mcp:work.read",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const actor = await machineGrantActor(
			context,
			orgId,
			"list_machine_grants",
		);
		const wanted = input.machine?.toLowerCase();
		const enrolledMachine =
			actor.type === "external_agent" ? actor.machine : undefined;
		if (enrolledMachine && wanted && wanted !== enrolledMachine)
			return { grants: [] };
		const machine = enrolledMachine ?? wanted;
		const at = new Date().toISOString();
		const rows = await listMachineToolGrants(context.db, {
			orgId,
			at,
			...(input.tediId === undefined ? {} : { granteeId: input.tediId }),
			...(input.includeInactive
				? {
						endedSince: new Date(
							Date.parse(at) - MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS,
						).toISOString(),
					}
				: {}),
		});
		const named = rows.filter(
			(row) =>
				row.granteeType === "tedi" &&
				(machine === undefined || row.machineName.toLowerCase() === machine),
		);
		if (actor.type === "external_agent" || actor.admin)
			return { grants: named.map((row) => toMachineToolGrant(row, at)) };
		const owned = new Set<string>();
		for (const name of new Set(
			named.map((row) => row.machineName.toLowerCase()),
		))
			if ((await machineOwner(context, orgId, name))?.id === actor.id)
				owned.add(name);
		return {
			grants: named
				.filter((row) => owned.has(row.machineName.toLowerCase()))
				.map((row) => toMachineToolGrant(row, at)),
		};
	});

export const createGrantProcedure = machinesOs.createGrant
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the signed-in member who owns the machine may grant a tedi a tool on it; the handler checks it",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const person = await machineGrantPerson(context, orgId);
		const wanted = input.machine.toLowerCase();
		const machine = (await listMachines(context.db, { orgId })).find(
			(candidate) => candidate.machineName.toLowerCase() === wanted,
		);
		if (!machine)
			throw createError(
				ErrorCodes.NOT_FOUND,
				`No machine named "${input.machine}" reports to this organization`,
			);
		const owner = await machineOwner(context, orgId, machine.machineName);
		if (owner?.id !== person.id || owner.subject !== person.subject)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in owner of this machine can grant tools on it",
			);
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.tediId,
			orgId,
		);
		if (!tedi || tedi.retiredAt !== null)
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		const createdAt = new Date();
		const expiresAt = new Date(
			createdAt.getTime() + input.durationMinutes * 60_000,
		).toISOString();
		const commands = input.commands ?? [input.command ?? null];
		const rows = await createMachineToolGrants(
			context.db,
			[...new Set(commands)].map((command) => ({
				id: crypto.randomUUID(),
				orgId,
				machineName: machine.machineName,
				granteeType: "tedi" as const,
				granteeId: tedi.id,
				tool: input.tool,
				command,
				folder: input.folder ?? null,
				grantedBy: person.id,
				createdAt: createdAt.toISOString(),
				expiresAt,
			})),
		);
		const grants = rows.map((row) => toMachineToolGrant(row));
		for (const grant of grants)
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId: person.id,
				actorType: "user",
				action: "machine_grant.created",
				resourceType: "machine_tool_grant",
				resourceId: grant.grantId,
				metadata: {
					machine: grant.machine,
					tediId: grant.tediId,
					rule: grant.rule,
					expiresAt: grant.expiresAt,
				},
			});
		return { grants };
	});

export const revokeGrantProcedure = machinesOs.revokeGrant
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the machine's signed-in owner or an organization owner or admin may revoke its grants; the handler checks it",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const actor = await machineGrantActor(
			context,
			orgId,
			"revoke_machine_grant",
		);
		const existing = await getMachineToolGrant(context.db, {
			orgId,
			id: input.grantId,
		});
		if (
			!existing ||
			(actor.type === "external_agent"
				? existing.machineName.toLowerCase() !== actor.machine
				: !actor.admin &&
					(await machineOwner(context, orgId, existing.machineName))?.id !==
						actor.id)
		)
			throw createError(ErrorCodes.NOT_FOUND, "Machine grant not found");
		const at = new Date().toISOString();
		const row = await revokeMachineToolGrant(context.db, {
			orgId,
			id: existing.id,
			revokedBy: actor.id,
			at,
		});
		if (!row)
			throw createError(ErrorCodes.NOT_FOUND, "Machine grant not found");
		if (row.revokedAt === at && row.revokedBy === actor.id)
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId: actor.id,
				actorType: actor.type,
				action: "machine_grant.revoked",
				resourceType: "machine_tool_grant",
				resourceId: row.id,
				metadata: { machine: row.machineName, tediId: row.granteeId },
			});
		return toMachineToolGrant(row, at);
	});
