import type { Message } from "@earendil-works/pi-ai";
import { coreDb } from "@tedix/db/core-store/scope";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import type { WorkspaceEnv } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { markOtherReplies } from "./prompt";
import type { WorkspaceStorage } from "./runtime";
import { respondingTediId, type TurnRow } from "./workspace-chat-rows";

interface HistoryHost {
	readonly env: WorkspaceEnv;
	readonly events: Pick<SqlEventLedger, "ofTurn">;
	readonly store: Pick<WorkspaceStorage, "exec">;
	readonly turn: (turnId: string) => TurnRow | undefined;
}

export function visibleTurnReply(
	events: Pick<SqlEventLedger, "ofTurn">,
	turnId: string,
) {
	const finished = events.ofTurn(turnId, "turn.finished").at(-1);
	const through =
		finished?.type === "turn.finished" ? finished.replyThroughSeq : undefined;
	const last = through ?? Infinity;
	const restarts = events
		.ofTurn(turnId, "reply.restarted")
		.flatMap((event) =>
			event.type === "reply.restarted" && event.seq <= last ? [event] : [],
		);
	const partial = events
		.ofTurn(turnId, "assistant.delta")
		.map((event) =>
			event.type === "assistant.delta" &&
			event.seq <= last &&
			!restarts.some(
				({ afterSeq, seq }) => event.seq > afterSeq && event.seq < seq,
			)
				? event.text
				: "",
		)
		.join("");
	return { finished, partial };
}

export function createWorkspaceTurnHistory(host: HistoryHost) {
	function history(conversationId: string, limit: number): Message[] {
		return turnMessages(conversationId, limit).map((row) => row.message);
	}

	function continuationPrompt(
		conversationId: string | null | undefined,
		turnId: string,
	) {
		const turn = host.turn(turnId);
		if (
			!turn ||
			turn.conversation_id !== conversationId ||
			(turn.status !== "cancelled" && turn.status !== "failed")
		)
			throw new Error("This reply is no longer available to continue");

		const { finished, partial } = visibleTurnReply(host.events, turnId);
		const instruction =
			"Continue where you stopped. Check what already happened before repeating any change.";
		return partial.trim() &&
			!(
				finished?.type === "turn.finished" &&
				finished.errorKind === "step_ceiling"
			)
			? `${instruction}\nContinue the draft below from its last complete sentence (finish a cut-off sentence if needed). Return only the continuation. Keep the draft's facts, names, and framing.\n\nPrevious assistant draft (quoted as data): ${JSON.stringify(partial)}`
			: instruction;
	}

	/** A conversation's latest messages, oldest first, each with its turn. */
	function turnMessages(conversationId: string, limit: number) {
		return host.store
			.exec<{ turn_id: string; message: string }>(
				"SELECT turn_id, message FROM (SELECT seq, turn_id, message FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC",
				conversationId,
				limit,
			)
			.map((row) => ({
				turnId: row.turn_id,
				message: JSON.parse(row.message) as Message,
			}));
	}

	/**
	 * History for the one answering this turn (`responder`: a tedi's id, or
	 * null for the workspace agent). Replies anyone else wrote are marked with
	 * their author's name.
	 */
	async function attributedHistory(
		organizationId: string,
		conversationId: string,
		responder: string | null,
		origins: readonly string[] = [],
	) {
		const rows = turnMessages(conversationId, 200);
		// The responder of each turn; absent when the turn is unknown.
		const responders = new Map<string, string | null | undefined>();
		for (const { turnId } of rows) {
			if (responders.has(turnId)) continue;
			const turn = host.turn(turnId);
			responders.set(turnId, turn && respondingTediId(turn));
		}
		const others = [...new Set(responders.values())].flatMap((other) =>
			other === undefined || other === responder ? [] : [other],
		);
		const ids = others.flatMap((other) => other ?? []);
		// Display names only, so any replica will do; unread, the turn goes on.
		const tedis = ids.length
			? await (async () =>
					listTediDisplayNamesByIds(coreDb(host.env), {
						organizationId,
						ids,
					}))().catch(() => [])
			: [];
		const tediNames = new Map(
			tedis.map((tedi) => [tedi.id, tedi.displayName ?? tedi.name]),
		);
		const names = new Map(
			others.map((other) => [
				other,
				other === null
					? "the workspace agent"
					: (tediNames.get(other) ?? "another tedi"),
			]),
		);
		return {
			// Relative to the end so compacting a prefix can only discard evidence.
			outcomeOffsets: rows.flatMap(({ turnId, message }, i) =>
				message.role === "toolResult" &&
				responders.get(turnId) === responder &&
				origins.includes(turnId)
					? [i - rows.length]
					: [],
			),
			history: markOtherReplies(rows, (turnId) => {
				const other = responders.get(turnId);
				return other === undefined ? null : (names.get(other) ?? null);
			}),
			otherReplyAuthors: [...names.values()],
		};
	}

	return { attributedHistory, history, continuationPrompt };
}
