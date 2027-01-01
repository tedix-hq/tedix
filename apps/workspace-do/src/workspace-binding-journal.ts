import { hashArguments } from "@tedix/agent-governance/hash";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import {
	ENDED_CODE_RUN_ERROR,
	type InvokeBinding,
	type ScriptReply,
} from "./workspace-binding-call";

import {
	callFailureText,
	unknownActionResult,
	unsavedReadResult,
} from "./call-failure";
import { isBindingName, isReadCall } from "./workspace-binding-guards";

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

/** Every call of one script starts with this part of its loopback key. */
const scriptPrefix = (turnId: string, operationId: string) =>
	`${JSON.stringify([turnId, operationId]).slice(0, -1)},`;

export function createBindingJournal(host: Host) {
	const unknown = {
		ok: false as const,
		unknown: true as const,
		error: unknownActionResult,
	};

	// Claim and check identities in one SQLite turn. As in FacetDispatchJournal,
	// only an absent receipt permits a send; a matching hash is not a new grant.
	// A held call sent nothing: it is answered when the person decides.
	async function dispatch(
		call: Call,
		active: () => boolean,
		send: () => Promise<Reply>,
	): Promise<ScriptReply> {
		let hasRun = false;
		try {
			return await claimAndSend(
				call,
				active,
				() => {
					hasRun = true;
				},
				send,
			);
		} catch (error) {
			if (!hasRun) throw error;
			console.error("workspace_call_result_not_saved", {
				tool: `${call.binding}.${call.method}`,
				error: callFailureText(error),
			});
			return notSaved(call, error);
		}
	}

	/** The call ran, but its result or place could not be saved. */
	function notSaved(call: Call, error: unknown): ScriptReply {
		const read =
			isBindingName(call.binding) && isReadCall(call.binding, call.method);
		const reason = ` Reported error: ${callFailureText(error)}`;
		const reply = read
			? { ok: false as const, error: unsavedReadResult + reason }
			: { ...unknown, error: unknownActionResult + reason };
		try {
			if (read)
				host.store.run(
					"UPDATE binding_calls SET status = 'returned', result = ? WHERE turn_id = ? AND call_key = ? AND status = 'claimed'",
					JSON.stringify(reply),
					call.turnId,
					call.callKey,
				);
			else markUnknown(call.runId, call.callKey, reply);
			return inOrder(call, reply);
		} catch {
			// The storage is what failed. The script still gets the honest answer.
			return reply;
		}
	}

	async function claimAndSend(
		call: Call,
		active: () => boolean,
		/** From here on the call has run, now or before this replay. */
		ran: () => void,
		send: () => Promise<Reply>,
	): Promise<ScriptReply> {
		const hash = await hashArguments([call.binding, call.method, call.args]);
		if (!active()) return { ok: false, error: ENDED_CODE_RUN_ERROR };
		const [previous] = host.store.exec<{
			args_hash: string;
			result: string | null;
			status: string;
		}>(
			"SELECT args_hash, result, status FROM binding_calls WHERE turn_id = ? AND call_key = ?",
			call.turnId,
			call.callKey,
		);
		if (previous) {
			if (previous.args_hash !== hash)
				return inOrder(call, {
					ok: false,
					error:
						"This script call changed during replay. Nothing was sent. Do not repeat the earlier action.",
				});
			if (previous.status === "held") return { held: true };
			ran();
			return inOrder(
				call,
				previous.result === null ? unknown : JSON.parse(previous.result),
			);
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
		let reply: Reply;
		try {
			// The object's output gate commits the claim before any outbound call.
			ran();
			reply = await send();
		} catch (error) {
			// The reason lets the model and the person check the right thing.
			const failed = {
				...unknown,
				error: `${unknownActionResult} Reported error: ${callFailureText(error)}`,
			};
			markUnknown(call.runId, call.callKey, failed);
			return inOrder(call, failed);
		}
		if (!active() || (!reply.ok && reply.unknown)) {
			markUnknown(call.runId, call.callKey);
			return inOrder(call, unknown);
		}
		if (!reply.ok && reply.held) {
			const { held, ...refusal } = reply;
			host.store.run(
				"UPDATE binding_calls SET status = 'held', approval_id = ?, result = ? WHERE turn_id = ? AND call_key = ? AND status = 'claimed'",
				held,
				JSON.stringify(refusal),
				call.turnId,
				call.callKey,
			);
			return { held: true };
		}
		const [saved] = host.store.exec(
			"UPDATE binding_calls SET status = 'returned', result = ? WHERE turn_id = ? AND call_key = ? AND status = 'claimed' RETURNING call_key",
			JSON.stringify(reply),
			call.turnId,
			call.callKey,
		);
		return inOrder(call, saved ? reply : unknown);
	}

	/**
	 * Give a reply its place among the script's replies, once. A script that
	 * runs several calls at a time goes on in the order their replies come back,
	 * so a replay gets them in that same order.
	 */
	function inOrder(call: Call, reply: Reply): ScriptReply {
		const [, operationId] = JSON.parse(call.callKey) as [string, string];
		const [row] = host.store.exec<{ reply_seq: number; replied_at: number }>(
			`UPDATE binding_calls SET replied_at = coalesce(replied_at, ?), reply_seq = coalesce(reply_seq,
				(SELECT coalesce(max(other.reply_seq), 0) + 1 FROM binding_calls AS other WHERE other.turn_id = ? AND instr(other.call_key, ?) = 1))
			 WHERE turn_id = ? AND call_key = ? RETURNING reply_seq, replied_at`,
			Date.now(),
			call.turnId,
			scriptPrefix(call.turnId, operationId),
			call.turnId,
			call.callKey,
		);
		return {
			...reply,
			...(row ? { order: row.reply_seq, at: row.replied_at } : {}),
		};
	}

	/** Every call of a script that had to wait for an approval. */
	function approvalCalls(turnId: string, operationId: string) {
		return host.store.exec<{ approval_id: string; tool: string }>(
			"SELECT approval_id, tool FROM binding_calls WHERE turn_id = ? AND instr(call_key, ?) = 1 AND approval_id IS NOT NULL ORDER BY rowid",
			turnId,
			scriptPrefix(turnId, operationId),
		);
	}

	/** Approvals a script has asked for and not yet read the answer of. */
	function openApprovals(turnId: string, operationId: string) {
		return host.store.exec<{
			approval_id: string;
			call_key: string;
			status: string;
			tool: string;
			result: string | null;
		}>(
			"SELECT approval_id, call_key, status, tool, result FROM binding_calls WHERE turn_id = ? AND instr(call_key, ?) = 1 AND approval_id IS NOT NULL AND reply_seq IS NULL ORDER BY rowid",
			turnId,
			scriptPrefix(turnId, operationId),
		);
	}

	/** Answer a held call, unless its script no longer waits for it. */
	function answerHeld(approvalId: string, reply: Reply) {
		return host.store.exec<{ turn_id: string }>(
			"UPDATE binding_calls SET status = ?, result = ? WHERE approval_id = ? AND status = 'held' RETURNING turn_id",
			!reply.ok && reply.unknown ? "unknown" : "returned",
			!reply.ok && reply.unknown ? null : JSON.stringify(reply),
			approvalId,
		)[0]?.turn_id;
	}

	/** Stop waiting: a held call answers that it still needs approval. */
	function releaseHeld(turnId: string, operationId: string) {
		host.store.run(
			"UPDATE binding_calls SET status = 'returned' WHERE turn_id = ? AND instr(call_key, ?) = 1 AND status = 'held'",
			turnId,
			scriptPrefix(turnId, operationId),
		);
	}

	// On wake all in-memory senders are gone. At the end of a script only
	// its outstanding calls have lost their receiver.
	function markUnknown(
		runId?: string,
		callKey?: string,
		reply?: Extract<Reply, { ok: false }>,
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
		return host.store.exec<{ tool: string; count: number }>(
			`SELECT tool, COUNT(*) AS count FROM binding_calls
			 WHERE turn_id = ? AND status = 'unknown'
			 AND ${operationId === undefined ? "run_id = ?" : "instr(call_key, ?) = 1"}
			 GROUP BY tool ORDER BY tool`,
			turnId,
			operationId === undefined ? runId : scriptPrefix(turnId, operationId),
		);
	}

	return {
		dispatch,
		markUnknown,
		unknownCalls,
		approvalCalls,
		openApprovals,
		answerHeld,
		releaseHeld,
	};
}
