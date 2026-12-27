/**
 * One round for a machine: store the answers it sends, write their change
 * records, and claim its next waiting calls. A machine's poll and its open
 * connection both go through here, so an answer is stored and recorded the
 * same way whichever path brought it.
 */

import { MACHINE_REVIEW_TOOL } from "@tedix/api-contract/schemas/machine-tool-names";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { OrganizationMachineClaimInput } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { recordMachineToolPoll } from "@tedix/db/queries/machines/polls";
import type { BaseContext } from "../rpc/orpc";
import { recheckAttemptCheckoutCall } from "./machine-attempt-checkout";
import { writeMachineToolResultRecords } from "./machine-change-records";
import type { PushedMachineToolCall } from "./machine-connection-protocol";
import { organizationMachineRuntime } from "./organization-machine";

type Db = BaseContext["db"];
type ClaimParams = Omit<OrganizationMachineClaimInput, "epoch">;

export type MachineClaimRoundResult =
	| { fenced: true; answeredCallIds: string[] }
	| {
			fenced: false;
			calls: PushedMachineToolCall[];
			/** Answers this reporter has stored, now or in an earlier round. */
			answeredCallIds: string[];
	  };

/**
 * The round with its fence and the answers that really were stored. With
 * `epoch` it is refused when a newer connection holds the lease: the
 * organization's store checks it in the same step as the claim.
 */
export async function runMachineClaimRoundChecked(
	db: Db,
	params: ClaimParams,
	options: {
		bindings: object;
		epoch?: number;
		/** Reads the lease again after the round. */
		stillCurrent?: () => boolean;
	},
): Promise<MachineClaimRoundResult> {
	const epoch = options.epoch ?? (options.stillCurrent ? 0 : undefined);
	const result = await organizationMachineRuntime(
		options.bindings,
	).organizationMachineClaim({ ...params, epoch });
	if (result.fenced) return { fenced: true, answeredCallIds: [] };
	const { calls: rows, storedCalls, answeredCallIds } = result;
	await recordMachineToolPoll(db, params);
	await writeMachineToolResultRecords({
		orgId: params.orgId,
		reporterId: params.reporterId,
		calls: storedCalls,
	});
	if (
		storedCalls.some(
			(call) =>
				call.tool === "run_command" || call.tool === MACHINE_REVIEW_TOOL,
		)
	) {
		const { wakeMachineCommandRequesters } =
			await import("./machine-command-wake");
		await wakeMachineCommandRequesters(
			db,
			options.bindings,
			params.orgId,
			storedCalls,
		);
	}
	// A connection replaced during the round hands nothing out;
	// what it claimed expires unanswered and is queued again by its caller.
	if (options.stillCurrent && !options.stillCurrent())
		return { fenced: true, answeredCallIds };
	const calls = await Promise.all(
		rows.map(async (call) => {
			const stored = readStoredMachineToolInput(call.input);
			const { commandSession, approvedOnCard } = stored;
			const input = await recheckAttemptCheckoutCall(
				db,
				params.orgId,
				params.machineName,
				{ ...call, input: stored.input, approvedOnCard },
			);
			// Older runners ignore envelope metadata and still validate the same tool input.
			return {
				callId: call.id,
				tool: call.tool,
				input,
				...(commandSession === undefined ? {} : { commandSession }),
				requestedBy: { type: call.requestedByType, id: call.requestedById },
			};
		}),
	);
	return { fenced: false, answeredCallIds, calls };
}

export async function runMachineClaimRound(
	db: Db,
	params: ClaimParams,
	options: { bindings: object },
): Promise<PushedMachineToolCall[]> {
	const result = await runMachineClaimRoundChecked(db, params, options);
	return result.fenced ? [] : result.calls;
}

/**
 * A stored call keeps the command session, the wake conversation and how a
 * terminal was allowed next to its arguments. They are routing data, never one of the tool's arguments.
 */
export function readStoredMachineToolInput(stored: string): {
	input: MachineToolInput;
	commandSession?: string;
	replyConversationId?: string;
	workspaceCommandOrigin?: string;
	workspaceCommandRetryDevice?: string;
	approvedMachineOwner?: string;
	/** The owner approved this checkout command on a card. */
	approvedOnCard?: boolean;
	terminalGranted?: boolean;
	terminalPerson?: string;
} {
	const {
		commandSession,
		replyConversationId,
		workspaceCommandOrigin,
		workspaceCommandRetryDevice,
		approvedMachineOwner,
		approvedOnCard,
		terminalGranted,
		terminalPerson,
		...input
	} = JSON.parse(stored) as MachineToolInput;
	return {
		input,
		...(typeof commandSession === "string" ? { commandSession } : {}),
		...(typeof replyConversationId === "string" ? { replyConversationId } : {}),
		...(typeof workspaceCommandOrigin === "string"
			? { workspaceCommandOrigin }
			: {}),
		...(typeof workspaceCommandRetryDevice === "string"
			? { workspaceCommandRetryDevice }
			: {}),
		...(typeof approvedMachineOwner === "string"
			? { approvedMachineOwner }
			: {}),
		...(approvedOnCard === true ? { approvedOnCard } : {}),
		...(terminalGranted === true ? { terminalGranted } : {}),
		...(typeof terminalPerson === "string" ? { terminalPerson } : {}),
	};
}
