/**
 * Machines and their tool calls. A runner names its machine in its health
 * reports and lists the tools the machine accepts; a member or a tedi queues
 * a call for that machine; the machine's runner claims the call and returns a
 * bounded result. A machine lists the write tools only when its owner switched
 * them on in the runner's settings on that machine; nothing here can.
 */

import {
	organizationMachinePilot,
	restoreOrganizationMachineState,
} from "../../services/organization-machine";
import { implement } from "@orpc/server";
import { machinesContract } from "@tedix/api-contract/contracts/machines";
import {
	isMachineChatTurn,
	MACHINE_TOOL_CALL_LIST_DEFAULT_RANGE_MS,
	MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS,
	MACHINES_USE_SCOPE,
	MACHINES_WRITE_SCOPE,
} from "@tedix/api-contract/schemas/machines";
import {
	isMachineReporter,
	listMachines,
	listMachineToolCallsInRange,
} from "@tedix/db/queries/machines";
import {
	createMachineToolGrants,
	getMachineToolGrant,
	listMachineToolGrants,
	revokeMachineToolGrant,
} from "@tedix/db/queries/machine-grants";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toMachineToolGrant } from "../../services/machine-grants";
import { machineOwner } from "../../services/machine-owner";
import {
	readStoredMachineToolInput,
	runMachineClaimRound,
} from "../../services/machine-claim-round";
import {
	createMachineDevice,
	getMachineDevice,
	listMachineDevices,
	revokeMachineDevice,
} from "@tedix/db/queries/machine-devices";
import { getMemberNameByUserId } from "@tedix/db/queries/member-reads";
import { reviewHomeMachineWrite } from "../../services/home-machine-write";
import {
	disconnectMachineDevice,
	machineClaimRefusal,
	machineDeviceKeyHash,
	newMachineDeviceKey,
	toMachineDevice,
} from "../../services/machine-devices";
import { mintMachineConnectionTicket } from "../../services/machine-connections";
import {
	listOrganizationMachines,
	queueMachineToolCall,
	readMachineToolCallFor,
} from "../../services/machine-tool-calls";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withAuthorization } from "../orpc-authorization";
import {
	machineReporterAccount,
	requireMachineGrantRunner,
} from "./machines-principal";
import {
	assertTediAccess,
	verifiedActiveUserMembership,
} from "./work-items-principal";

const os = implement(machinesContract).$context<BaseContext>().use(withAuth);

/**
 * Who may queue and read a call: a signed-in member, or a tedi whose call the
 * tedi runtime sent with the machine scope. A tedi reaching the API any other
 * way is refused, so the runtime's own rule for when a tedi is offered these
 * tools cannot be bypassed.
 */
async function machineToolRequester(context: BaseContext, orgId: string) {
	if (context.tediId) {
		if (
			context.authType !== "service-binding" ||
			!context.tediScopes?.includes(MACHINES_USE_SCOPE)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A tedi can use a machine only from a chat that offers it the machine tools",
			);
		await assertTediAccess(context, context.tediId, orgId);
		return { type: "tedi" as const, id: context.tediId, admin: false };
	}
	if (
		context.authType === "user" &&
		typeof context.user?.sub === "string" &&
		!context.externalAgentPrincipalId
	) {
		const membership = await verifiedActiveUserMembership(context, orgId);
		return {
			type: "user" as const,
			id: membership.userId,
			admin: membership.role === "owner" || membership.role === "admin",
		};
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Using a machine needs a signed-in member of the organization",
	);
}

const listProcedure = os.list
	.use(withAuthorization("tedis:read", "mcp:work.read", MACHINES_USE_SCOPE))
	.use(withOrg)
	.handler(async ({ context }) => ({
		machines: await listOrganizationMachines(context, context.organizationId),
	}));

const requestToolCallProcedure = os.requestToolCall
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires an active member of the organization, or a tedi sent by the tedi runtime with the machine scope",
			},
			"mcp:work.write",
			MACHINES_USE_SCOPE,
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const requester = await machineToolRequester(context, orgId);
		return queueMachineToolCall(context, {
			orgId,
			requester,
			tediMayWrite: context.tediScopes?.includes(MACHINES_WRITE_SCOPE) ?? false,
			input,
			reviewWrite: (call) =>
				reviewHomeMachineWrite(context, {
					orgId,
					tediId: requester.id,
					call,
				}),
		});
	});

const readToolCallProcedure = os.readToolCall
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler returns a call only to the one who queued it or to an organization admin",
			},
			"mcp:work.read",
			MACHINES_USE_SCOPE,
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const requester = await machineToolRequester(context, orgId);
		return readMachineToolCallFor(context, {
			orgId,
			requester,
			callId: input.callId,
		});
	});

/**
 * An owner's or admin's list of the organization's calls, with their input,
 * so each can be checked against its hash in the change ledger. A person
 * only: a tedi or an external agent is refused.
 */
const listToolCallsProcedure = os.listToolCalls
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler lets only a signed-in active owner or admin of the organization list calls with their input",
			},
			"mcp:observe.read",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		// The same reader as the change ledger: the signed-in person, also
		// when the gateway forwards their call.
		const subject =
			context.authType === "user" ? context.user?.sub : context.descopeUserId;
		if (
			context.tediId ||
			context.externalAgentPrincipalId ||
			typeof subject !== "string" ||
			!(await isActiveOwnerOrAdmin(context, context.organizationId, subject))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in active owner or admin of the organization can list machine tool calls",
			);
		// `until` is exclusive: by default it is just past now, so a call made
		// in this very millisecond is listed too.
		const until = input.until ?? new Date(Date.now() + 1).toISOString();
		const from =
			input.from ??
			new Date(
				Date.parse(until) - MACHINE_TOOL_CALL_LIST_DEFAULT_RANGE_MS,
			).toISOString();
		const span = Date.parse(until) - Date.parse(from);
		if (span <= 0 || span > MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"from must precede until, and the range may cover at most 7 days",
			);
		const pilot = organizationMachinePilot(context.env, context.organizationId);
		const rangeParams = {
			orgId: context.organizationId,
			from,
			until,
			...(input.machine === undefined ? {} : { machineName: input.machine }),
			writesOnly: input.writesOnly,
			order: input.order,
			...(input.cursor === undefined
				? {}
				: { after: { createdAt: input.cursor.at, id: input.cursor.id } }),
			limit: input.limit + 1,
		};
		const rows = pilot
			? await pilot.organizationMachineCallsList(rangeParams)
			: await listMachineToolCallsInRange(context.db, rangeParams);
		const page = rows.slice(0, input.limit);
		const last = page.at(-1);
		return {
			from,
			until,
			calls: page.map((row) => ({
				callId: row.id,
				machine: row.machineName,
				tool: row.tool,
				// A chat turn holds a person's conversation; only its sender reads it.
				input: isMachineChatTurn(row.tool)
					? {}
					: readStoredMachineToolInput(row.input).input,
				status: row.status,
				requestedBy: { type: row.requestedByType, id: row.requestedById },
				createdAt: row.createdAt,
				...(row.claimedAt === null ? {} : { claimedAt: row.claimedAt }),
				...(row.finishedAt === null ? {} : { finishedAt: row.finishedAt }),
				...(row.error === null ? {} : { error: row.error }),
				...(row.resultChars === null ? {} : { resultChars: row.resultChars }),
			})),
			nextCursor:
				rows.length > input.limit && last
					? { at: last.createdAt, id: last.id }
					: null,
		};
	});

const claimToolCallsProcedure = os.claimToolCalls
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the account that reports this machine's health under this reporter id may claim its calls; the handler checks it",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const account = await machineReporterAccount(context, orgId);
		if (!account)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the runner that reports this machine's health may claim its calls. Send a health report with this machine name from the same sign-in first",
			);
		const refusal = await machineClaimRefusal(context, {
			orgId,
			machineName: input.machineName,
			account,
			...(input.device ? { device: input.device } : {}),
		});
		if (refusal) throw createError(ErrorCodes.FORBIDDEN, refusal);
		// A linked Mac proves itself with its device key; any other machine by
		// the health reports its runner sent from the same sign-in.
		if (
			!input.device &&
			!(await isMachineReporter(context.db, {
				orgId,
				reporterId: input.reporterId,
				machineName: input.machineName,
				reportedBy: account,
			}))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the runner that reports this machine's health may claim its calls. Send a health report with this machine name from the same sign-in first",
			);
		const identity = {
			orgId,
			machineName: input.machineName,
			reporterId: input.reporterId,
			reporterAccount: account,
			...(input.device ? { deviceId: input.device.id } : {}),
		};
		const [calls, connection] = await Promise.all([
			runMachineClaimRound(
				context.db,
				{
					...identity,
					limit: input.limit,
					results: input.results,
				},
				{ bindings: context.env },
			),
			mintMachineConnectionTicket(context.env, identity),
		]);
		return { calls, ...(connection ? { connection } : {}) };
	});

/** A signed-in person of the organization, not a tedi or an agent. */
async function machineDevicePerson(context: BaseContext, orgId: string) {
	if (
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.authType !== "user" ||
		typeof context.user?.sub !== "string"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Linked Macs are managed only by a signed-in member of the organization",
		);
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"active",
		"Managing linked Macs",
	);
	return {
		subject: context.user.sub,
		userId: membership.userId,
		admin: membership.role === "owner" || membership.role === "admin",
	};
}

const listDevicesProcedure = os.listDevices
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in active member of the organization",
			},
			"mcp:work.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		const person = await machineDevicePerson(context, orgId);
		const rows = await listMachineDevices(context.db, { orgId });
		return {
			devices: rows.map((row) =>
				toMachineDevice(
					row,
					person.admin || row.linkedByUserId === person.userId,
				),
			),
		};
	});

const linkDeviceProcedure = os.linkDevice
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in active member of the organization",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const person = await machineDevicePerson(context, orgId);
		const email =
			typeof context.user?.email === "string" ? context.user.email : null;
		const linkedByName =
			(await getMemberNameByUserId(context.db, orgId, person.subject)) ?? email;
		const key = newMachineDeviceKey();
		const row = await createMachineDevice(context.db, {
			id: crypto.randomUUID(),
			orgId,
			name: input.name,
			keyHash: await machineDeviceKeyHash(key),
			ownerAccount: `user:${person.userId}`,
			linkedByUserId: person.userId,
			linkedByName: linkedByName?.slice(0, 200) ?? null,
			linkedAt: new Date().toISOString(),
		});
		return {
			organizationId: orgId,
			device: toMachineDevice(row, true),
			key,
		};
	});

const revokeDeviceProcedure = os.revokeDevice
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler lets only the member who linked the Mac, or an owner or admin, revoke it",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const person = await machineDevicePerson(context, orgId);
		const row = await getMachineDevice(context.db, {
			orgId,
			deviceId: input.deviceId,
		});
		if (!row || row.revokedAt)
			throw createError(ErrorCodes.NOT_FOUND, "No such linked Mac");
		if (!person.admin && row.linkedByUserId !== person.userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the person who linked this Mac, or an owner or admin, may revoke it",
			);
		const revokedAt = new Date().toISOString();
		if (
			!(await revokeMachineDevice(context.db, {
				orgId,
				deviceId: row.id,
				deviceName: row.name,
				revokedByUserId: person.userId,
				at: revokedAt,
			}))
		)
			throw createError(ErrorCodes.NOT_FOUND, "No such linked Mac");
		await disconnectMachineDevice(context.env, {
			orgId,
			machineName: row.name,
		});
		return { deviceId: row.id, revokedAt };
	});

async function machineStateAdmin(context: BaseContext, orgId: string) {
	if (
		context.authType !== "user" ||
		typeof context.user?.sub !== "string" ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Machine state is available only to a signed-in owner or admin",
		);
	const membership = await verifiedActiveUserMembership(context, orgId);
	if (membership.role !== "owner" && membership.role !== "admin")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an organization owner or admin may use machine state",
		);
	return { id: membership.userId, admin: true };
}

const exportStateProcedure = os.exportState
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in owner or admin of the organization",
			},
			"mcp:work.read",
		),
	)
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		await machineStateAdmin(context, orgId);
		const pilot = organizationMachinePilot(context.env, orgId);
		if (!pilot)
			throw createError(
				ErrorCodes.PRECONDITION_FAILED,
				"This organization does not keep machine state in its own store",
			);
		return pilot.organizationMachineStateExport({ orgId });
	});

const restoreStateProcedure = os.restoreState
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a signed-in owner or admin of the organization",
			},
			"mcp:work.write",
		),
	)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const actor = await machineStateAdmin(context, orgId);
		return restoreOrganizationMachineState(context.env, {
			orgId,
			restoreId: input.restoreId,
			actor,
			snapshot: input.snapshot,
		});
	});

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

const listGrantsProcedure = os.listGrants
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

const createGrantProcedure = os.createGrant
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

const revokeGrantProcedure = os.revokeGrant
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

export const machinesContractRouter = os.router({
	list: listProcedure,
	requestToolCall: requestToolCallProcedure,
	readToolCall: readToolCallProcedure,
	listToolCalls: listToolCallsProcedure,
	listDevices: listDevicesProcedure,
	linkDevice: linkDeviceProcedure,
	revokeDevice: revokeDeviceProcedure,
	claimToolCalls: claimToolCallsProcedure,
	exportState: exportStateProcedure,
	restoreState: restoreStateProcedure,
	listGrants: listGrantsProcedure,
	createGrant: createGrantProcedure,
	revokeGrant: revokeGrantProcedure,
});
