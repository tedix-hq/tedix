import { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type {
	AgentOpenSession,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { agentFailure } from "./agent-failure";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import {
	messageEvent,
	subagentsIn,
	terminalEvent,
	toolEvent,
	usageEvent,
} from "./codex-agent-events";
import {
	CodexRequestRejected,
	textInput,
	type codexAppServer,
	type CodexProviderRequest,
} from "./codex-lane-thread";
import { agentExecutionSettings } from "./lane-execution-settings";

export interface CodexSessionOptions {
	onSpawn?: (pid: number) => void;
	onNotification?: (method: string, params: Record<string, unknown>) => void;
	/** How often an active turn is re-read, so a turn owned by an earlier process still ends. */
	pollMs?: number;
	/** Keep a provider request open; return false to refuse it at once. */
	onRequest?: (request: CodexProviderRequest) => boolean;
}

type Server = ReturnType<typeof codexAppServer>;
type CodexTurn = {
	id: string;
	status: string;
	error?: unknown;
	items: Array<Record<string, unknown>>;
};

export function codexSession(
	server: Server,
	threadId: string,
	open: AgentOpenSession,
	options: CodexSessionOptions,
): AgentSession {
	const settings = executionSettings(
		"codex",
		agentExecutionSettings(open.settings),
	);
	const snapshot: AgentSessionSnapshot = {
		version: 1,
		sessionId: threadId,
		cwd: open.cwd,
		model: open.model,
		settings: open.settings,
		...(open.resume?.pending && { pending: { ...open.resume.pending } }),
	};
	const events = new AgentEvents();
	const seenItems = new Set<string>();
	// A finished turn is reported once; recovering it again only confirms delivery.
	const finished = new Set<string>();
	let active: { marker: string; turnId?: string } | undefined;
	let closed = false;
	let poll: ReturnType<typeof setInterval> | undefined;
	const subagents = new Map<string, boolean>();
	let polling = false;
	const trackSubagent = (turnId: string, id: string, open: boolean) => {
		const previous = subagents.get(id);
		subagents.set(id, open);
		if (open === (previous ?? false)) return;
		events.push({
			type: "subagent",
			turnId,
			id,
			status: open ? "open" : "closed",
		});
	};
	const threadStatus = async (id: string) => {
		const result = await server.call("thread/read", { threadId: id });
		if (
			isRecord(result) &&
			isRecord(result.thread) &&
			result.thread.id === id &&
			isRecord(result.thread.status)
		)
			return result.thread.status;
	};
	const subagentIdle = async (id: string) =>
		(await threadStatus(id))?.type === "idle";

	const message = (turnId: string, item: Record<string, unknown>) => {
		const event = messageEvent(turnId, item);
		if (!event || seenItems.has(event.id)) return;
		seenItems.add(event.id);
		events.push(event.message);
	};
	const finish = (turn: CodexTurn, recovered?: true) => {
		if (!active || active.turnId !== turn.id) return;
		finished.add(turn.id);
		active = undefined;
		clearInterval(poll);
		for (const item of turn.items) message(turn.id, item);
		events.push(terminalEvent(turn, recovered));
		events.push({
			type: "session_status",
			status: closed ? "closed" : "ready",
		});
		if (closed) server.close();
	};
	const readTurn = async (match: (turn: CodexTurn) => boolean) => {
		const page = await server.call("thread/turns/list", {
			threadId,
			limit: 20,
			itemsView: "full",
		});
		const turns =
			isRecord(page) && Array.isArray(page.data)
				? (page.data as CodexTurn[])
				: [];
		return turns.find(
			(turn) => isRecord(turn) && Array.isArray(turn.items) && match(turn),
		);
	};
	const begin = (turnId: string, marker: string) => {
		if (active?.turnId === turnId) return;
		active = { marker, turnId };
		subagents.clear();
		snapshot.pending = { marker, turnId };
		events.push({ type: "turn_started", marker, turnId });
		events.push({ type: "session_status", status: "running" });
		clearInterval(poll);
		// Notifications reach only the process that started the turn; a re-read ends any other.
		poll = setInterval(() => {
			if (polling) return;
			polling = true;
			void (async () => {
				const turn = await readTurn((turn) => turn.id === turnId);
				if (active?.turnId !== turnId) return;
				if (turn && turn.status !== "inProgress") {
					finish(turn);
					return;
				}
				await Promise.allSettled(
					[...subagents]
						.filter(([, open]) => open)
						.map(async ([id]) => {
							if ((await subagentIdle(id)) && active?.turnId === turnId)
								trackSubagent(turnId, id, false);
						}),
				);
			})()
				.catch(() => {})
				.finally(() => {
					polling = false;
				});
		}, options.pollMs ?? 5_000);
	};

	server.listen(
		(method, params) => {
			if (method === "account/rateLimits/updated") {
				options.onNotification?.(method, params);
				return;
			}
			if (
				method === "thread/status/changed" &&
				active?.turnId &&
				typeof params.threadId === "string" &&
				subagents.has(params.threadId) &&
				isRecord(params.status) &&
				(params.status.type === "idle" || params.status.type === "active")
			)
				trackSubagent(
					active.turnId,
					params.threadId,
					params.status.type === "active",
				);
			if (params.threadId !== threadId) return;
			const turn = isRecord(params.turn) ? params.turn : undefined;
			const turnId = turn?.id ?? params.turnId;
			if (
				method === "turn/started" &&
				active &&
				!active.turnId &&
				typeof turnId === "string"
			)
				begin(turnId, active.marker);
			if (method === "serverRequest/resolved" && active?.turnId)
				events.push({
					type: "request",
					turnId: active.turnId,
					id: String(params.requestId),
					status: "resolved",
				});
			if (!active?.turnId || turnId !== active.turnId) return;
			options.onNotification?.(method, params);
			events.push({ type: "activity", turnId });
			const item = isRecord(params.item) ? params.item : undefined;
			if (item && (method === "item/started" || method === "item/completed")) {
				const event = toolEvent(
					turnId,
					item,
					method === "item/completed" ? "closed" : "open",
				);
				if (event) {
					events.push(event);
					if (item.type === "collabAgentToolCall")
						for (const [id, open] of subagentsIn(item))
							trackSubagent(turnId, id, open);
				}
			}
			if (method === "item/completed" && item) message(turnId, item);
			if (method === "thread/tokenUsage/updated") {
				const event = usageEvent(turnId, params.tokenUsage);
				if (event) events.push(event);
			}
			if (method === "turn/completed" && turn)
				finish({
					id: turnId,
					status: String(turn.status),
					error: turn.error,
					items: Array.isArray(turn.items) ? turn.items : [],
				});
		},
		(error) => {
			const turnId = active?.turnId;
			if (turnId)
				events.push({
					type: "turn_terminal",
					turnId,
					status: "failed",
					failure: agentFailure(new AgentUnavailable(error.message), "turn"),
				});
			active = undefined;
			clearInterval(poll);
			events.push({ type: "session_status", status: "closed" });
			events.end();
		},
		(request) => {
			if (request.params.threadId !== threadId) return false;
			const turnId = active?.turnId;
			const id = String(request.id);
			if (turnId)
				events.push({ type: "request", turnId, id, status: "pending" });
			const handled = options.onRequest?.(request) ?? false;
			// An unhandled request is refused by the transport as soon as this returns.
			if (!handled && turnId)
				events.push({ type: "request", turnId, id, status: "resolved" });
			return handled;
		},
	);
	events.push({ type: "session_status", status: "ready" });

	const session: AgentSession = {
		events,
		async startTurn({ text, marker, outputSchema }) {
			if (closed) throw new Error("Agent session is closed");
			if (active?.turnId) {
				if (!(await session.steer!({ text, marker })))
					throw new Error("Codex turn ended before steering");
				return;
			}
			if (active) throw new AgentUnavailable("Codex turn start is unconfirmed");
			active = { marker };
			if (server.child.pid) options.onSpawn?.(server.child.pid);
			snapshot.pending = { marker };
			let result: unknown;
			try {
				result = await server.call("turn/start", {
					threadId,
					clientUserMessageId: marker,
					input: textInput(text),
					...(outputSchema && { outputSchema }),
					effort: settings.effort,
					approvalPolicy: (settings.effectivePermission ?? settings.permission)!
						.approval,
				});
			} catch (error) {
				if (error instanceof CodexRequestRejected && !active?.turnId)
					active = undefined;
				throw error;
			}
			const turnId =
				isRecord(result) && isRecord(result.turn) ? result.turn.id : undefined;
			if (typeof turnId !== "string")
				throw new Error("Codex did not return the active turn ID");
			if (!finished.has(turnId)) begin(turnId, marker);
		},
		async steer({ text, marker }) {
			const expectedTurnId = active?.turnId;
			if (!expectedTurnId) return false;
			const result = await server.call("turn/steer", {
				threadId,
				expectedTurnId,
				clientUserMessageId: marker,
				input: textInput(text),
			});
			if (!isRecord(result) || result.turnId !== expectedTurnId)
				throw new Error("Codex did not confirm steering the active turn");
			snapshot.pending = { marker, turnId: expectedTurnId };
			return true;
		},
		turnProcessId: () => server.child.pid,
		async confirmStallSafe() {
			const turnId = active?.turnId;
			if (!turnId) return false;
			const turn = await readTurn((candidate) => candidate.id === turnId);
			if (
				!turn ||
				turn.status !== "inProgress" ||
				!turn.items.every(
					(item) =>
						isRecord(item) &&
						(["userMessage", "agentMessage", "reasoning", "plan"].includes(
							String(item.type),
						) ||
							["completed", "failed", "declined", "interrupted"].includes(
								String(item.status),
							)),
				)
			)
				return false;
			const candidates = new Map<string, boolean>();
			for (const item of turn.items)
				if (item.type === "collabAgentToolCall")
					for (const [id, open] of subagentsIn(item)) candidates.set(id, open);
			const parentStatus = await threadStatus(threadId);
			if (
				parentStatus?.type !== "active" ||
				!Array.isArray(parentStatus.activeFlags) ||
				parentStatus.activeFlags.length > 0
			)
				return false;
			const idle = await Promise.all(
				[...candidates]
					.filter(([, open]) => open)
					.map(([id]) => subagentIdle(id)),
			);
			return (
				idle.every(Boolean) &&
				active?.turnId === turnId &&
				![...subagents.values()].some(Boolean)
			);
		},
		async interrupt() {
			const turnId = active?.turnId;
			if (!turnId) return;
			await server.call("turn/interrupt", { threadId, turnId });
		},
		async recover(marker, turnId) {
			if (closed) throw new Error("Agent session is closed");
			// Codex keeps the client message ID on the user item it delivered.
			const turn = await readTurn((row) =>
				turnId
					? row.id === turnId
					: row.items.some(
							(item) => item.type === "userMessage" && item.clientId === marker,
						),
			);
			if (!turn) return "unknown";
			if (finished.has(turn.id)) return "delivered";
			if (server.child.pid) options.onSpawn?.(server.child.pid);
			begin(turn.id, marker);
			if (turn.status !== "inProgress") finish(turn, true);
			else {
				for (const item of turn.items) {
					if (!isRecord(item) || typeof item.id !== "string") continue;
					if (item.status === "inProgress") {
						const event = toolEvent(turn.id, item, "open");
						if (event) events.push(event);
					}
					if (item.type === "collabAgentToolCall")
						for (const [id, open] of subagentsIn(item))
							trackSubagent(turn.id, id, open);
				}
			}
			return "delivered";
		},
		snapshot: () => structuredClone(snapshot),
		async close() {
			if (closed) return;
			closed = true;
			events.end();
			// Closing detaches observation; a running turn keeps its app-server until it ends.
			if (!active || !active.turnId) {
				clearInterval(poll);
				server.close();
			}
		},
	};
	return session;
}
