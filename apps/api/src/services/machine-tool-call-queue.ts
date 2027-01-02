/**
 * Queueing and reading machine tool calls, for whoever has already been
 * identified as the requester: the HTTP route identifies a signed-in member
 * or a tedi sent by the tedi runtime; the workspace store's entrypoint
 * identifies the person who sent a chat turn. Both paths apply the same
 * queueing and read-access rules.
 */

import {
	isMachineCommandControl,
	isMachineTerminalControl,
	isMachineTerminalUse,
	isMachineWriteTool,
	machineCallNeedsPerson,
	MACHINE_REVIEW_TOOL,
	machineToolNotAccepted,
	needsMachineWriteApproval,
	type HomeMachineWriteTool,
} from "@tedix/api-contract/schemas/machine-tool-names";
import {
	type BrowserAccess,
	parseMachineToolInput,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	MACHINE_CHECKOUT_ISOLATION_KEY,
	machineWorkspaceAttempt,
} from "@tedix/api-contract/schemas/machine-grants";
import { listActiveMachineToolGrantsFor } from "@tedix/db/queries/machine-grants";
import { findMachineDeviceForName } from "@tedix/db/queries/machine-devices";
import { listMachines } from "@tedix/db/queries/machines/reports";
import { getMachineWritesOff } from "@tedix/db/queries/runner-policy";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { browserChatKey } from "./browser-chat-key";
import {
	type MachineToolRefusal,
	type MachineToolRequester,
	writeMachineToolQueuedRecord,
	writeMachineToolRefusedRecord,
} from "./machine-change-records";
import { pushMachineToolCalls } from "./machine-connections";
import {
	attemptCheckoutDecision,
	CHECKOUT_RUN_ENDED,
	checkoutRunEnded,
} from "./machine-attempt-checkout";
import { machineGrantApproval } from "./machine-grants";
import { ownOpenTerminal, terminalOpenGrant } from "./machine-terminals";
import type { MachineCallRequest } from "./machine-tool-call-model";
import {
	commandRecoveryWindow,
	isRecoverableCommand,
} from "./machine-command-recovery";
import {
	createQueuedMachineCall,
	readQueuedMachineCall,
	stopQueuedMachineCommand,
} from "./organization-machine";

export { readMachineToolCallFor } from "./machine-tool-call-read";

type MachineWriteApproval = NonNullable<
	Parameters<typeof writeMachineToolQueuedRecord>[0]["approval"]
>;
type Deps = Pick<BaseContext, "db" | "env">;

const RETRY_NEEDS_LINKED_DEVICE =
	"To retry after reconnecting, link your own computer to this organization with the same Tedix account you use in this chat. On that computer, open Tedix Desktop → Settings → This Mac (This computer on Linux) and link it there. A computer can be online without being linked.";

/**
 * Queue one call for a machine. Refused when a tedi asks for a write tool or
 * a read under the owner's home folder outside a chat with a signed-in person,
 * unless an active grant from the machine's owner covers the call (which also
 * stands in for the owner's approval card), or when the machine is unknown or
 * does not accept the tool. While the owner's own-checkout switch holds the
 * tedi to its task's checkout, no such grant counts. A known offline
 * machine can pick the call up when it reconnects within the claim window.
 * Every refusal is recorded in the change
 * ledger; a failed record write is logged and the original error still thrown.
 */
export async function queueMachineToolCall(
	deps: Deps,
	params: {
		orgId: string;
		requester: MachineToolRequester;
		/** A tedi may use the write tools only in a chat with a signed-in person. */
		tediMayWrite: boolean;
		workspaceCommandChat?: string;
		workspaceCommandOrigin?: string;
		browserMessageAt?: number;
		browserAccess?: BrowserAccess;
		workspaceCommandRetryOwner?: string;
		/** Set only by the workspace chat approval path. */
		workspaceChat?: boolean;
		/** The person a tedi acts for in a workspace chat. */
		workspacePerson?: string;
		/** The workspace chat showed no card because a grant covers this call. */
		underGrant?: boolean;
		input: MachineCallRequest;
		/** Set only after validating a stored human decision. */
		approvedWrite?: { callId: string; receipt: MachineWriteApproval };
		reviewWrite?: (
			call: MachineCallRequest & { tool: HomeMachineWriteTool },
			/** Ask for this call alone; no earlier decision covers it. */
			onceOnly: boolean,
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
				machineToolNotAccepted(
					machine.machineName,
					input.tool,
					machine.machineTools,
				),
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
	if (
		input.tool === "terminal_open" &&
		machineWorkspaceAttempt(checked.input.workspace)
	)
		throw await refuse(
			"invalid_input",
			createError(
				ErrorCodes.BAD_REQUEST,
				"A task's own checkout takes no live terminal, because its commands must stay in the sandbox. Use run_command there",
			),
			machine.machineName,
		);
	const terminalPerson =
		requester.type === "tedi" ? params.workspacePerson : undefined;
	const terminal = isMachineTerminalUse(input.tool)
		? await ownOpenTerminal(deps, {
				orgId,
				id: String(checked.input.terminal),
				machineName: machine.machineName,
				requester,
				person: terminalPerson,
			})
		: undefined;
	if (isMachineTerminalUse(input.tool) && !terminal)
		throw await refuse(
			"invalid_input",
			createError(
				ErrorCodes.NOT_FOUND,
				"Terminal not found: it is not open yet, or someone else opened it",
			),
			machine.machineName,
		);
	const asksOwner =
		needsMachineWriteApproval(input.tool) && !params.workspaceChat;
	// While a task of this tedi runs here with the owner's switch on, only the
	// switch decides. Reading or ending what was started before runs nothing
	// new. In a workspace chat a person asks; only the checkout is held there.
	const held =
		requester.type === "tedi" &&
		!params.approvedWrite &&
		machineCallNeedsPerson(input.tool, checked.input) &&
		!isMachineCommandControl(input.tool) &&
		!isMachineTerminalControl(input.tool) &&
		// A reviewer has no tools, so it cannot leave the task's checkout.
		input.tool !== MACHINE_REVIEW_TOOL &&
		(!params.workspaceChat || machineWorkspaceAttempt(checked.input.workspace))
			? await attemptCheckoutDecision(deps.db, {
					orgId,
					tediId: requester.id,
					machineName: machine.machineName,
					tool: input.tool,
					input: checked.input,
				})
			: undefined;
	const grantApproval = held
		? held.approval
		: params.underGrant
			? requester.type === "tedi" && input.tool === "terminal_open"
				? await terminalOpenGrant(deps, {
						orgId,
						tediId: requester.id,
						machineName: machine.machineName,
						input: checked.input,
					})
				: undefined
			: requester.type === "tedi" &&
				  !params.approvedWrite &&
				  (grantRequired || asksOwner)
				? await machineGrantApproval(deps, {
						orgId,
						tediId: requester.id,
						machineName: machine.machineName,
						tool: input.tool,
						// A folder grant covers a terminal by where that terminal started.
						input: terminal
							? { ...checked.input, folder: terminal.folder ?? "" }
							: checked.input,
					})
				: undefined;
	if (params.underGrant && !grantApproval)
		throw await refuse(
			"write_scope_missing",
			createError(
				ErrorCodes.FORBIDDEN,
				`The Live terminals permission on ${machine.machineName} just ended, so nothing was opened. Call again to ask the person`,
			),
			machine.machineName,
		);
	if (held && !grantApproval && (grantRequired || !asksOwner))
		throw await refuse(
			"write_scope_missing",
			createError(
				ErrorCodes.FORBIDDEN,
				`While this tedi's task runs on ${machine.machineName}, it works only in the checkout made for that task, and this ${input.tool} call is outside what that checkout allows. Other grants do not count until the task's run ends`,
			),
			machine.machineName,
		);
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
		if (await checkoutRunEnded(deps.db, orgId, checked.input.workspace))
			throw await refuse(
				"checkout_run_ended",
				createError(ErrorCodes.CONFLICT, CHECKOUT_RUN_ENDED),
				machine.machineName,
			);
		const review = await params.reviewWrite(
			{
				...input,
				tool: input.tool,
				machine: machine.machineName,
				input: checked.input,
			},
			held !== undefined,
		);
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
	const chatKind = params.workspaceCommandChat ? "workspace" : "direct";
	const commandSession = !chat
		? undefined
		: input.tool === "run_command"
			? await sha256Hex(
					JSON.stringify([orgId, requester.type, requester.id, chatKind, chat]),
				)
			: input.tool === "browser_tab"
				? await browserChatKey(deps.env, {
						orgId,
						requester,
						personId: params.workspacePerson ?? approval?.approverId,
						kind: chatKind,
						chat,
					})
				: undefined;
	// A tedi's background command or review wakes it once, where it asked.
	const replyConversationId =
		((input.tool === "run_command" && checked.input.background === true) ||
			input.tool === MACHINE_REVIEW_TOOL) &&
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
			[MACHINE_CHECKOUT_ISOLATION_KEY]: grantApproval?.commandIsolation,
			commandSession,
			browserMessageAt: params.browserMessageAt,
			browserAccess: params.browserAccess,
			replyConversationId,
			workspaceCommandOrigin: params.workspaceCommandOrigin,
			workspaceCommandRetryDevice: retryOwner ? device?.id : undefined,
			// Fence sender-bound browser calls again when a runner claims them.
			approvedMachineOwner:
				input.tool === "browser_tab" &&
				(params.browserAccess || params.browserMessageAt)
					? params.workspacePerson
					: approval?.approverId,
			sharedBrowserOwner:
				input.tool === "browser_tab" &&
				(!params.browserAccess || params.browserMessageAt)
					? params.workspacePerson
					: undefined,
			approvedOnCard:
				approval &&
				!grantApproval &&
				machineWorkspaceAttempt(checked.input.workspace)
					? true
					: undefined,
			...(input.tool === "terminal_open"
				? {
						terminalGranted: grantApproval ? true : undefined,
						terminalPerson,
					}
				: {}),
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
