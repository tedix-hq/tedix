import { MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS } from "@tedix/api-contract/schemas/machine-constants";
import {
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	MACHINE_GRANT_ATTEMPT_PUBLISH,
	MACHINE_ISOLATED_COMMAND_GRANT,
	machinePermissionProfiles,
} from "@tedix/api-contract/schemas/machine-grants";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import {
	createMachineToolGrants,
	getMachineToolGrant,
	listMachineToolGrants,
	revokeMachineToolGrant,
} from "@tedix/db/queries/machine-grants";
import { listMachines } from "@tedix/db/queries/machines/reports";
import { listPublishAttemptGrants } from "@tedix/db/queries/machines/attempt-checkout";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toMachineToolGrant } from "../../services/machine-grants";
import { machineOwner } from "../../services/machine-owner";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { machinesOs } from "./machines-implementer";
import { requireMachineGrantRunner } from "./machines-principal";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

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
		// The publish check signs in as its own Attempt's session, on any Mac.
		// It may ask about that one Attempt and needs no enrolled runner.
		const attemptSession =
			input.publishAttempt && context.externalAgentPrincipalId
				? (await verifiedExternalAgent(context, orgId))?.executor.sessionId
				: undefined;
		const actor = attemptSession
			? { type: "attempt" as const }
			: await machineGrantActor(context, orgId, "list_machine_grants");
		const wanted = input.machine?.toLowerCase();
		const enrolledMachine =
			actor.type === "external_agent" ? actor.machine : undefined;
		if (enrolledMachine && wanted && wanted !== enrolledMachine)
			return { grants: [] };
		const machine = enrolledMachine ?? wanted;
		const at = new Date().toISOString();
		if (input.publishAttempt) {
			if (!machine || input.includeInactive) return { grants: [] };
			const owner = await machineOwner(context, orgId, machine);
			if (
				!owner ||
				(actor.type === "user" && owner.id !== actor.id && !actor.admin)
			)
				return { grants: [] };
			const rows = await listPublishAttemptGrants(context.db, {
				...input.publishAttempt,
				orgId,
				machineName: machine,
				at,
				ownerId: owner.id,
				executorSessionId: attemptSession,
				...(input.tediId ? { tediId: input.tediId } : {}),
			});
			return { grants: rows.map((grant) => toMachineToolGrant(grant, at)) };
		}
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
		if (actor.type !== "user" || actor.admin)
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
		const profile = machinePermissionProfiles.find(
			(entry) => entry.revision === input.profileRevision,
		);
		if (input.profileRevision && !profile)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Unknown machine permission profile",
			);
		if (profile?.requiresFolder && !input.folder)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose an approved folder for this profile",
			);
		const selected = input.selectedRules && new Set(input.selectedRules);
		const profileRules = profile?.rules.filter(
			(rule) => !selected || selected.has(rule.command ?? rule.tool),
		);
		if (selected && profileRules?.length !== selected.size)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose only permissions from this profile revision",
			);
		const rules =
			profileRules ??
			[...new Set(input.commands ?? [input.command ?? null])].map(
				(command) => ({
					tool: input.tool!,
					command,
				}),
			);
		const assignmentId = profile ? crypto.randomUUID() : null;
		const rows = await createMachineToolGrants(
			context.db,
			rules.map(({ tool, command }) => ({
				id: crypto.randomUUID(),
				orgId,
				machineName: machine.machineName,
				granteeType: "tedi" as const,
				granteeId: tedi.id,
				assignmentId,
				profileRevision: profile?.revision ?? null,
				tool:
					tool === "run_command" && profile?.commandIsolation
						? MACHINE_ISOLATED_COMMAND_GRANT
						: tool,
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
					...(profile
						? { profileRevision: profile.revision, assignmentId }
						: {}),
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
		if (input.entireAssignment && !existing.assignmentId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This grant has no profile assignment",
			);
		const revoked = await revokeMachineToolGrant(context.db, {
			orgId,
			id: existing.id,
			...(existing.tool === MACHINE_GRANT_ATTEMPT_CHECKOUT ||
			existing.tool === MACHINE_GRANT_ATTEMPT_PUBLISH
				? { assignedTaskSwitch: existing }
				: {}),
			...(input.entireAssignment && existing.assignmentId
				? { assignmentId: existing.assignmentId }
				: {}),
			revokedBy: actor.id,
			at,
		});
		for (const row of revoked)
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId: actor.id,
				actorType: actor.type,
				action: "machine_grant.revoked",
				resourceType: "machine_tool_grant",
				resourceId: row.id,
				metadata: {
					machine: row.machineName,
					tediId: row.granteeId,
					...(row.assignmentId
						? {
								assignmentId: row.assignmentId,
								profileRevision: row.profileRevision,
								entireAssignment: !!input.entireAssignment,
							}
						: {}),
				},
			});
		const grant =
			revoked.find((row) => row.id === existing.id) ??
			(await getMachineToolGrant(context.db, { orgId, id: existing.id }));
		if (!grant)
			throw createError(ErrorCodes.NOT_FOUND, "Machine grant not found");
		return toMachineToolGrant(grant, at);
	});
