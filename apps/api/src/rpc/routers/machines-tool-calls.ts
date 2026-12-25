import { isMachineChatTurn } from "@tedix/api-contract/schemas/machine-tool-names";
import {
	MACHINE_TOOL_CALL_LIST_DEFAULT_RANGE_MS,
	MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS,
	MACHINES_USE_SCOPE,
	MACHINES_WRITE_SCOPE,
} from "@tedix/api-contract/schemas/machine-constants";
import { listMachineToolCallsInRange } from "@tedix/db/queries/machines/tool-calls";
import { reviewHomeMachineWrite } from "../../services/home-machine-write";
import { readMachineCallReceipts } from "../../services/machine-call-receipts";
import { readStoredMachineToolInput } from "../../services/machine-claim-round";
import {
	queueMachineToolCall,
	readMachineToolCallFor,
} from "../../services/machine-tool-call-queue";
import { organizationMachinePilot } from "../../services/organization-machine";
import { listOrganizationMachines } from "../../services/organization-machine-list";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { machinesOs } from "./machines-implementer";
import { assertTediAccess } from "./work-items-tedi-access";
import { verifiedActiveUserMembership } from "./work-items-user-membership";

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

export const listProcedure = machinesOs.list
	.use(withAuthorization("tedis:read", "mcp:work.read", MACHINES_USE_SCOPE))
	.use(withOrg)
	.handler(async ({ context }) => ({
		machines: await listOrganizationMachines(context, context.organizationId),
	}));

export const requestToolCallProcedure = machinesOs.requestToolCall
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

export const readToolCallProcedure = machinesOs.readToolCall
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

/** An independent Check's view of the calls the Work it reviews cites. */
export const readCallReceiptsProcedure = machinesOs.readCallReceipts
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.use(withOrg)
	.handler(async ({ input, context }) =>
		readMachineCallReceipts(context, context.organizationId, input),
	);

/**
 * An owner's or admin's list of the organization's calls, with their input,
 * so each can be checked against its hash in the change ledger. A person
 * only: a tedi or an external agent is refused.
 */
export const listToolCallsProcedure = machinesOs.listToolCalls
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
