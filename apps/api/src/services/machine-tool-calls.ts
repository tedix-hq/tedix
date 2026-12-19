/**
 * Queueing and reading machine tool calls, for whoever has already been
 * identified as the requester: the HTTP route identifies a signed-in member
 * or a tedi sent by the tedi runtime; the workspace store's entrypoint
 * identifies the person who sent a chat turn. Every rule about the machine
 * and the tool lives here, so both paths apply the same ones.
 */

import {
	isMachineChatTurn,
	isMachineCommandControl,
	isMachineWriteTool,
	machineCallNeedsPerson,
	needsMachineWriteApproval,
	type HomeMachineWriteTool,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { type Machine } from "@tedix/api-contract/schemas/machines";
import {
	type MachineToolCall,
	type RequestMachineToolCallInputSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { listActiveMachineToolGrantsFor } from "@tedix/db/queries/machine-grants";
import {
	findMachineDeviceForName,
	listMachineDeviceNames,
} from "@tedix/db/queries/machine-devices";
import { listMachines } from "@tedix/db/queries/machines/reports";
import { getMachineWritesOff } from "@tedix/db/queries/runner-policy";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type {
	MachineDeviceRow,
	MachineToolCallRow,
} from "@tedix/db/schema/machines";
import type * as z from "zod";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	type MachineToolRefusal,
	type MachineToolRequester,
	writeMachineToolQueuedRecord,
	writeMachineToolRefusedRecord,
} from "./machine-change-records";
import { machineConnected, pushMachineToolCalls } from "./machine-connections";
import { machineGrantApproval } from "./machine-grants";
import {
	commandRecoveryWindow,
	isRecoverableCommand,
} from "./machine-command-recovery";
import {
	createQueuedMachineCall,
	readQueuedMachineCall,
	stopQueuedMachineCommand,
} from "./organization-machine";

type MachineWriteApproval = NonNullable<
	Parameters<typeof writeMachineToolQueuedRecord>[0]["approval"]
>;
type Deps = Pick<BaseContext, "db" | "env">;

const RETRY_NEEDS_LINKED_DEVICE =
	"To retry after reconnecting, link your own Mac to this organization with the same Tedix account you use in this chat. On that Mac, open Tedix Desktop → Settings → This Mac → Link this Mac. A computer can be online without being linked.";

export function toMachineToolCall(row: MachineToolCallRow): MachineToolCall {
	return {
		callId: row.id,
		machine: row.machineName,
		tool: row.tool,
		status: row.status,
		...(row.result === null ? {} : { result: row.result }),
		...(row.error === null ? {} : { error: row.error }),
		createdAt: row.createdAt,
		...(row.claimedAt === null
			? {}
			: {
					queueWaitMs: Math.max(
						0,
						Date.parse(row.claimedAt) - Date.parse(row.createdAt),
					),
				}),
		...(row.finishedAt === null ? {} : { finishedAt: row.finishedAt }),
	};
}

/** The organization's machines; one with an open connection is online, whatever its last report. */
export async function listOrganizationMachines(
	deps: Deps,
	orgId: string,
): Promise<Machine[]> {
	const [reported, writesOff, devices] = await Promise.all([
		listMachines(deps.db, { orgId }),
		getMachineWritesOff(deps.db, orgId),
		listMachineDeviceNames(deps.db, { orgId }),
	]);
	const link = (row: MachineDeviceRow) => ({
		deviceId: row.id,
		linkedBy: { userId: row.linkedByUserId, name: row.linkedByName },
		linkedAt: row.linkedAt,
	});
	// A revoked Mac is gone from the list even while its runner still reports.
	const machines: Machine[] = reported.flatMap((machine) => {
		const device = devices.get(machine.machineName.toLowerCase());
		if (device?.revokedAt) return [];
		return [device ? { ...machine, device: link(device) } : machine];
	});
	const listed = new Set(machines.map((m) => m.machineName.toLowerCase()));
	for (const device of devices.values())
		if (!device.revokedAt && !listed.has(device.nameKey))
			machines.push({
				machineName: device.name,
				device: link(device),
				executors: [],
				lastSeenAt: device.lastSeenAt ?? device.linkedAt,
				cliVersion: null,
				machineTools: [],
				online: false,
			});
	machines.sort((a, b) => a.machineName.localeCompare(b.machineName));
	return Promise.all(
		machines.map(async (machine) => ({
			...machine,
			machineTools: writesOff
				? machine.machineTools.filter((tool) => !isMachineWriteTool(tool))
				: machine.machineTools,
			online:
				machine.online ||
				(await machineConnected(deps.env, {
					orgId,
					machineName: machine.machineName,
				})),
		})),
	);
}

/**
 * Queue one call for a machine. Refused when a tedi asks for a write tool or
 * a read under the owner's home folder outside a chat with a signed-in person,
 * unless an active grant from the machine's owner covers the call (which also
 * stands in for the owner's approval card), or when the machine is unknown or
 * does not accept the tool. A known offline
 * machine can pick the call up when it reconnects within the claim window.
 * Every refusal is recorded in the change
 * ledger; a failed record write is logged and the original error still thrown.
 */
export type MachineCallRequest = z.infer<
	typeof RequestMachineToolCallInputSchema
>;

export async function queueMachineToolCall(
	deps: Deps,
	params: {
		orgId: string;
		requester: MachineToolRequester;
		/** A tedi may use the write tools only in a chat with a signed-in person. */
		tediMayWrite: boolean;
		workspaceCommandChat?: string;
		workspaceCommandOrigin?: string;
		workspaceCommandRetryOwner?: string;
		/** Set only by the workspace chat approval path. */
		workspaceChat?: boolean;
		input: MachineCallRequest;
		/** Set only after validating a stored human decision. */
		approvedWrite?: { callId: string; receipt: MachineWriteApproval };
		reviewWrite?: (
			call: MachineCallRequest & { tool: HomeMachineWriteTool },
		) => Promise<{ pendingId: string } | { receipt: MachineWriteApproval }>;
	},
) {
	const { orgId, requester, input } = params;
	const callId = params.approvedWrite?.callId ?? crypto.randomUUID();
	const refuse = async (
		reason: MachineToolRefusal,
		error: Error,
		machineName = input.machine,
	) => {
		await writeMachineToolRefusedRecord({
			orgId,
			callId,
			machineName,
			tool: input.tool,
			input: input.input,
			requester,
			reason,
		});
		return error;
	};
	if (
		input.tool === "push_branch" &&
		requester.type !== "tedi" &&
		!params.workspaceChat
	)
		throw await refuse(
			"write_scope_missing",
			createError(
				ErrorCodes.FORBIDDEN,
				"Push a branch from workspace chat, where the person can approve the card",
			),
		);
	// Outside a chat with a signed-in person, a tedi needs a standing grant
	// from the machine's owner; which grant covers the call is decided once
	// its input is checked.
	const grantRequired =
		requester.type === "tedi" &&
		machineCallNeedsPerson(input.tool, input.input) &&
		!params.tediMayWrite;
	if (
		grantRequired &&
		(
			await listActiveMachineToolGrantsFor(deps.db, {
				orgId,
				machineName: input.machine,
				grantee: requester,
				at: new Date().toISOString(),
			})
		).length === 0
	)
		throw await refuse(
			"write_scope_missing",
			createError(
				ErrorCodes.FORBIDDEN,
				"A tedi can read a person's folders, change files or run commands on a machine only from a chat with a signed-in person, or with a grant from the machine's owner",
			),
		);
	const wanted = input.machine.toLowerCase();
	const machine = (await listMachines(deps.db, { orgId })).find(
		(candidate) => candidate.machineName.toLowerCase() === wanted,
	);
	const device =
		machine &&
		(await findMachineDeviceForName(deps.db, {
			orgId,
			machineName: machine.machineName,
		}));
	if (!machine || device?.revokedAt)
		throw await refuse(
			"unknown_machine",
			createError(
				ErrorCodes.NOT_FOUND,
				params.workspaceCommandRetryOwner
					? RETRY_NEEDS_LINKED_DEVICE
					: `No machine named "${input.machine}" reports to this organization`,
			),
		);
	if (
		isMachineWriteTool(input.tool) &&
		(await getMachineWritesOff(deps.db, orgId))
	)
		throw await refuse(
			"tool_not_accepted",
			createError(
				ErrorCodes.FORBIDDEN,
				"Machine write tools are disabled by the organization runner policy",
			),
			machine.machineName,
		);
	if (!machine.machineTools.includes(input.tool))
		throw await refuse(
			"tool_not_accepted",
			createError(
				ErrorCodes.BAD_REQUEST,
				`${machine.machineName} does not accept ${input.tool}`,
			),
			machine.machineName,
		);
	const checked = parseMachineToolInput(input.tool, input.input);
	if (!checked.ok)
		throw await refuse(
			"invalid_input",
			createError(ErrorCodes.BAD_REQUEST, `${input.tool}: ${checked.message}`),
			machine.machineName,
		);
	const retryOwner = params.workspaceCommandRetryOwner;
	if (
		retryOwner &&
		(input.tool !== "run_command" ||
			!params.workspaceCommandOrigin ||
			!isRecoverableCommand(checked.input))
	)
		throw await refuse(
			"invalid_input",
			createError(
				ErrorCodes.BAD_REQUEST,
				"Ask in Workspace chat to run plain date, uptime, or tedix --version in the background, with no extra arguments or folder.",
			),
			machine.machineName,
		);
	if (retryOwner && device?.ownerAccount !== `user:${retryOwner}`)
		throw await refuse(
			"invalid_input",
			createError(ErrorCodes.BAD_REQUEST, RETRY_NEEDS_LINKED_DEVICE),
			machine.machineName,
		);
	const grantApproval =
		requester.type === "tedi" &&
		!params.approvedWrite &&
		(grantRequired ||
			(needsMachineWriteApproval(input.tool) && !params.workspaceChat))
			? await machineGrantApproval(deps, {
					orgId,
					tediId: requester.id,
					machineName: machine.machineName,
					tool: input.tool,
					input: checked.input,
				})
			: undefined;
	if (grantRequired && !grantApproval)
		throw await refuse(
			"write_scope_missing",
			createError(
				ErrorCodes.FORBIDDEN,
				`No active grant from the owner of ${machine.machineName} covers this ${input.tool} call`,
			),
			machine.machineName,
		);
	if (isMachineCommandControl(input.tool)) {
		const target = await readQueuedMachineCall(deps, {
			orgId,
			id: String(checked.input.callId),
		});
		if (
			!target ||
			target.tool !== "run_command" ||
			target.machineName !== machine.machineName ||
			target.requestedByType !== requester.type ||
			target.requestedById !== requester.id
		)
			throw await refuse(
				"invalid_input",
				createError(ErrorCodes.NOT_FOUND, "Machine command not found"),
				machine.machineName,
			);
		const recovery = commandRecoveryWindow(target);
		if (
			input.tool === "stop_command" &&
			(target.status === "pending" || recovery)
		) {
			if (
				await stopQueuedMachineCommand(deps, {
					orgId,
					id: target.id,
					stopExpiredAt: recovery ? target.expiresAt : undefined,
				})
			)
				return { callId: target.id, status: "done" as const };
			// Claim or another Stop may have won while this request was in flight.
			const current = await readQueuedMachineCall(deps, {
				orgId,
				id: target.id,
			});
			if (current && current.status !== "claimed")
				return { callId: target.id, status: current.status };
		}
		if (target.status !== "pending" && target.status !== "claimed" && !recovery)
			return { callId: target.id, status: target.status };
		if (recovery && input.tool === "read_command_output")
			return { callId: target.id, status: "pending" as const };
	}
	if (
		input.tool === "run_command" &&
		checked.input.background === true &&
		(!machine.machineTools.includes("read_command_output") ||
			!machine.machineTools.includes("stop_command"))
	)
		throw await refuse(
			"tool_not_accepted",
			createError(
				ErrorCodes.BAD_REQUEST,
				`${machine.machineName} does not support background commands yet`,
			),
			machine.machineName,
		);
	let approval = params.approvedWrite?.receipt ?? grantApproval;
	if (
		requester.type === "tedi" &&
		needsMachineWriteApproval(input.tool) &&
		!params.workspaceChat &&
		!approval
	) {
		if (!params.reviewWrite)
			throw await refuse(
				"write_scope_missing",
				createError(
					ErrorCodes.FORBIDDEN,
					"This machine write requires its owner's approval",
				),
				machine.machineName,
			);
		const review = await params.reviewWrite({
			...input,
			tool: input.tool,
			machine: machine.machineName,
			input: checked.input,
		});
		if ("pendingId" in review)
			return {
				callId: review.pendingId,
				status: "pending" as const,
				approvalRequestId: review.pendingId,
			};
		approval = review.receipt;
	}
	// A write tool's record is written before the call exists: if the
	// write fails, the request fails and nothing is queued for the
	// machine. Its outcome stays "unknown" until the result record.
	await writeMachineToolQueuedRecord({
		orgId,
		callId,
		machineName: machine.machineName,
		tool: input.tool,
		input: checked.input,
		requester,
		approval,
	});
	const chat = params.workspaceCommandChat ?? input.commandChat;
	const commandSession =
		input.tool === "run_command" && chat
			? await sha256Hex(
					JSON.stringify([
						orgId,
						requester.type,
						requester.id,
						params.workspaceCommandChat ? "workspace" : "direct",
						chat,
					]),
				)
			: undefined;
	// A tedi's background command wakes it once, where it asked, when it ends.
	const replyConversationId =
		input.tool === "run_command" &&
		checked.input.background === true &&
		requester.type === "tedi"
			? input.replyConversationId
			: undefined;
	const call = await createQueuedMachineCall(deps, {
		id: callId,
		orgId,
		machineName: machine.machineName,
		tool: input.tool,
		input: JSON.stringify({
			...checked.input,
			commandSession,
			replyConversationId,
			workspaceCommandOrigin: params.workspaceCommandOrigin,
			workspaceCommandRetryDevice: retryOwner ? device?.id : undefined,
			approvedMachineOwner: approval?.approverId,
		}),
		requestedBy: { type: requester.type, id: requester.id },
	});
	if (!call && params.approvedWrite) {
		const existing = await readQueuedMachineCall(deps, { orgId, id: callId });
		if (existing) return { callId, status: existing.status };
	}
	if (!call)
		throw await refuse(
			"queue_full",
			createError(
				ErrorCodes.CONFLICT,
				`Too many calls are waiting for ${machine.machineName}; try again in a minute`,
			),
			machine.machineName,
		);
	// With an open connection the machine gets the call now; else at its next poll.
	await pushMachineToolCalls(deps.env, {
		orgId,
		machineName: machine.machineName,
	});
	return { callId: call.id, status: call.status };
}

/** A call, for the one who queued it or an organization admin. */
export async function readMachineToolCallFor(
	deps: Deps,
	params: {
		orgId: string;
		requester: MachineToolRequester & { admin: boolean };
		callId: string;
	},
) {
	const call = await readQueuedMachineCall(deps, {
		orgId: params.orgId,
		id: params.callId,
	});
	const own =
		call?.requestedByType === params.requester.type &&
		call.requestedById === params.requester.id;
	// One answer for "no such call" and "not yours": a call id tells nothing.
	if (
		!call ||
		(!own && (isMachineChatTurn(call.tool) || !params.requester.admin))
	)
		throw createError(ErrorCodes.NOT_FOUND, "Machine tool call not found");
	return toMachineToolCall(
		commandRecoveryWindow(call)
			? { ...call, status: "pending", finishedAt: null }
			: call,
	);
}
