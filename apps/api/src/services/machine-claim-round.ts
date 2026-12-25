/**
 * One round for a machine: store the answers it sends, write their change
 * records, and claim its next waiting calls. A machine's poll and its open
 * connection both go through here, so an answer is stored and recorded the
 * same way whichever path brought it.
 */

import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { StoredMachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import {
	type ClaimMachineToolCallsParams,
	claimMachineToolCalls,
} from "@tedix/db/queries/machines/claim-round";
import { recordMachineToolPoll } from "@tedix/db/queries/machines/polls";
import type { BaseContext } from "../rpc/orpc";
import { recheckAttemptCheckoutCall } from "./machine-attempt-checkout";
import { writeMachineToolResultRecords } from "./machine-change-records";
import type { PushedMachineToolCall } from "./machine-connection-protocol";
import { organizationMachinePilot } from "./organization-machine";

type Db = BaseContext["db"];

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
 * `epoch` it is refused when a newer connection holds the lease: the pilot
 * organization's store checks it in the same step as the claim, and the
 * shared store checks its lease row in the batch that stores and claims calls.
 */
export async function runMachineClaimRoundChecked(
	db: Db,
	params: ClaimMachineToolCallsParams,
	options: {
		bindings?: object;
		epoch?: number;
		/** Reads the lease again after the shared store's round. */
		stillCurrent?: () => boolean;
	} = {},
): Promise<MachineClaimRoundResult> {
	const pilot = options.bindings
		? organizationMachinePilot(options.bindings, params.orgId)
		: undefined;
	let rows: {
		id: string;
		tool: StoredMachineToolName;
		input: string;
		requestedByType: "user" | "tedi";
		requestedById: string;
	}[];
	let storedCalls: Parameters<typeof writeMachineToolResultRecords>[0]["calls"];
	let answeredCallIds: string[];
	const epoch = options.epoch ?? (options.stillCurrent ? 0 : undefined);
	if (pilot) {
		const result = await pilot.organizationMachineClaim({
			orgId: params.orgId,
			machineName: params.machineName,
			reporterId: params.reporterId,
			reporterAccount: params.reporterAccount,
			deviceId: params.deviceId,
			limit: params.limit,
			results: params.results,
			epoch,
			at: params.at,
		});
		if (result.fenced) return { fenced: true, answeredCallIds: [] };
		rows = result.calls;
		storedCalls = result.storedCalls;
		answeredCallIds = result.answeredCallIds;
		await recordMachineToolPoll(db, params);
	} else {
		if (options.stillCurrent && !options.stillCurrent())
			return { fenced: true, answeredCallIds: [] };
		const claimed = await claimMachineToolCalls(db, {
			...params,
			epoch,
		});
		if (claimed.fenced) return { fenced: true, answeredCallIds: [] };
		rows = claimed.calls;
		storedCalls = claimed.storedCalls;
		answeredCallIds = claimed.answeredCallIds ?? [];
	}
	await writeMachineToolResultRecords({
		orgId: params.orgId,
		reporterId: params.reporterId,
		calls: storedCalls,
	});
	if (
		options.bindings &&
		storedCalls.some((call) => call.tool === "run_command")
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
	// A connection replaced during the shared store's round hands nothing out;
	// what it claimed expires unanswered and is queued again by its caller.
	if (options.stillCurrent && !options.stillCurrent())
		return { fenced: true, answeredCallIds };
	const calls = await Promise.all(
		rows.map(async (call) => {
			const stored = readStoredMachineToolInput(call.input);
			const { commandSession } = stored;
			const input = await recheckAttemptCheckoutCall(
				db,
				params.orgId,
				params.machineName,
				{ ...call, input: stored.input },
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
	params: ClaimMachineToolCallsParams,
	options: { bindings?: object } = {},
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
	terminalGranted?: boolean;
	terminalPerson?: string;
} {
	const {
		commandSession,
		replyConversationId,
		workspaceCommandOrigin,
		workspaceCommandRetryDevice,
		approvedMachineOwner,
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
		...(terminalGranted === true ? { terminalGranted } : {}),
		...(typeof terminalPerson === "string" ? { terminalPerson } : {}),
	};
}
