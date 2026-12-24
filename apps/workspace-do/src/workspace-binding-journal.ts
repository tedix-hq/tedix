import { hashArguments } from "@tedix/agent-governance/hash";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import {
	ENDED_CODE_RUN_ERROR,
	type InvokeBinding,
} from "./workspace-binding-call";

import { callFailureText, unknownActionResult } from "./call-failure";

type Reply = Awaited<ReturnType<InvokeBinding>>;
type Call = {
	callKey: string;
	conversationId: string;
	turnId: string;
	runId: string;
	binding: string;
	method: string;
	args: unknown[];
};

type Host = {
	store: WorkspaceStorage;
	ctx: DurableObjectState;
	events: Pick<SqlEventLedger, "append">;
};

export function createBindingJournal(host: Host) {
	const unknown = {
		ok: false as const,
		unknown: true as const,
		error: unknownActionResult,
	};

	// Claim and check identities in one SQLite turn. As in FacetDispatchJournal,
	// only an absent receipt permits a send; a matching hash is not a new grant.
	async function dispatch(
		call: Call,
		active: () => boolean,
		send: () => Promise<Reply>,
	): Promise<Reply> {
		const hash = await hashArguments([call.binding, call.method, call.args]);
		if (!active()) return { ok: false, error: ENDED_CODE_RUN_ERROR };
		const [previous] = host.store.exec<{
			args_hash: string;
			result: string | null;
		}>(
			"SELECT args_hash, result FROM binding_calls WHERE turn_id = ? AND call_key = ?",
			call.turnId,
			call.callKey,
		);
		if (previous) {
			if (previous.args_hash !== hash)
				return {
					ok: false,
					error:
						"This script call changed during replay. Nothing was sent. Do not repeat the earlier action.",
				};
			return previous.result === null ? unknown : JSON.parse(previous.result);
		}
		host.store.run(
			"INSERT INTO binding_calls(turn_id, call_key, run_id, conversation_id, tool, args_hash, status) VALUES (?, ?, ?, ?, ?, ?, 'claimed')",
			call.turnId,
			call.callKey,
			call.runId,
			call.conversationId,
			`${call.binding}.${call.method}`,
			hash,
		);
		try {
			// The object's output gate commits the claim before any outbound call.
			const reply = await send();
			if (!active() || (!reply.ok && reply.unknown)) {
				markUnknown(call.runId, call.callKey);
				return unknown;
			}
			const [saved] = host.store.exec(
				"UPDATE binding_calls SET status = 'returned', result = ? WHERE turn_id = ? AND call_key = ? AND status = 'claimed' RETURNING call_key",
				JSON.stringify(reply),
				call.turnId,
				call.callKey,
			);
			return saved ? reply : unknown;
		} catch (error) {
			// The reason lets the model and the person check the right thing.
			const reply = {
				...unknown,
				error: `${unknownActionResult} Reported error: ${callFailureText(error)}`,
			};
			markUnknown(call.runId, call.callKey, reply);
			return reply;
		}
	}

	// On wake all in-memory senders are gone. At the end of a script only
	// its outstanding calls have lost their receiver.
	function markUnknown(
		runId?: string,
		callKey?: string,
		reply?: typeof unknown,
	) {
		host.ctx.storage.transactionSync(() => {
			const rows = host.store.exec<{
				call_key: string;
				turn_id: string;
				conversation_id: string;
				tool: string;
			}>(
				`UPDATE binding_calls SET status = 'unknown', result = ? WHERE status = 'claimed'
				 ${runId === undefined ? "" : "AND run_id = ?"} ${callKey === undefined ? "" : "AND call_key = ?"}
				 RETURNING call_key, turn_id, conversation_id, tool`,
				// A replayed script gets the same answer again.
				reply ? JSON.stringify(reply) : null,
				...(runId === undefined ? [] : [runId]),
				...(callKey === undefined ? [] : [callKey]),
			);
			for (const row of rows)
				host.events.append(row.conversation_id, {
					type: "step.finished",
					turnId: row.turn_id,
					stepId: row.call_key,
					tool: row.tool,
					status: "unknown",
					durationMs: 0,
					summary: `${row.tool}: ${reply?.error ?? unknownActionResult}`,
				});
		});
	}

	function unknownCalls(turnId: string, runId: string, operationId?: string) {
		markUnknown(runId);
		// An interrupted script can leave unknown calls under an earlier run ID.
		// Match the stable part of the loopback's [turn, operation, sequence] key.
		const prefix = `${JSON.stringify([turnId, operationId]).slice(0, -1)},`;
		return host.store.exec<{ tool: string; count: number }>(
			`SELECT tool, COUNT(*) AS count FROM binding_calls
			 WHERE turn_id = ? AND status = 'unknown'
			 AND ${operationId === undefined ? "run_id = ?" : "instr(call_key, ?) = 1"}
			 GROUP BY tool ORDER BY tool`,
			turnId,
			operationId === undefined ? runId : prefix,
		);
	}

	return { dispatch, markUnknown, unknownCalls };
}
