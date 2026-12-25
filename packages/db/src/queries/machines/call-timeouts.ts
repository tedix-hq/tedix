import { and, eq, or, sql, type SQL } from "drizzle-orm";
import {
	MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_TERMINAL_WRITE_UNKNOWN_ERROR,
	MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_TIMEOUT_ERROR,
} from "@tedix/api-contract/schemas/machine-constants";
import type { DbQueryClient } from "../../query-client";
import { machineToolCalls } from "../../schema-pg/core";

/**
 * Settle calls whose time ran out: a waiting call nobody claimed expires, and
 * a claimed call without an answer fails. `scope` narrows it to one call or
 * one machine; the organization always bounds it.
 */
export function buildSettleOverdueStatement(
	db: DbQueryClient,
	params: {
		orgId: string;
		at: string;
		scope: { id: string } | { machineName: string };
		connectionFence?: SQL;
	},
) {
	const answerDeadline = new Date(
		Date.parse(params.at) - MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	).toISOString();
	// A command may run for its whole timeout before it counts as unanswered.
	const commandDeadline = new Date(
		Date.parse(params.at) - MACHINE_COMMAND_ANSWER_WINDOW_MS,
	).toISOString();
	const fileDeadline = new Date(
		Date.parse(params.at) - MACHINE_FILE_ANSWER_WINDOW_MS,
	).toISOString();
	const chatTurnDeadline = new Date(
		Date.parse(params.at) - MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	).toISOString();
	const unclaimed = sql`${machineToolCalls.status} = 'pending' AND ${machineToolCalls.expiresAt} <= ${params.at}`;
	const unanswered = sql`${machineToolCalls.status} = 'claimed' AND ${machineToolCalls.claimedAt} <= CASE WHEN ${machineToolCalls.tool} = 'run_command' THEN ${commandDeadline} WHEN ${machineToolCalls.tool} IN ('read_file', 'read_image') THEN ${fileDeadline} WHEN ${machineToolCalls.tool} IN ('run_chat_turn', 'run_local_chat_turn') THEN ${chatTurnDeadline} ELSE ${answerDeadline} END`;
	return db
		.update(machineToolCalls)
		.set({
			status: sql`CASE WHEN ${machineToolCalls.status} = 'pending' THEN 'expired' ELSE 'failed' END`,
			error: sql`CASE WHEN ${machineToolCalls.status} = 'pending' THEN ${machineToolCalls.error} WHEN ${machineToolCalls.tool} = 'terminal_write' THEN ${MACHINE_TERMINAL_WRITE_UNKNOWN_ERROR} ELSE ${MACHINE_TOOL_CALL_TIMEOUT_ERROR} END`,
			finishedAt: params.at,
		})
		.where(
			and(
				eq(machineToolCalls.orgId, params.orgId),
				params.connectionFence,
				"id" in params.scope
					? eq(machineToolCalls.id, params.scope.id)
					: eq(machineToolCalls.machineName, params.scope.machineName),
				or(sql`(${unclaimed})`, sql`(${unanswered})`),
			),
		);
}
