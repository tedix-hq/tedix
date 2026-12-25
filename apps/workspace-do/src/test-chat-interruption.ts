import type { AgentBrowserInterruptionCheck } from "@tedix/api-contract/schemas/agent-browser-chat";
import { chatSchedules } from "./chat-schedules";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import { stepLabel } from "./step-labels";
import type { InvokeBinding, WorkspaceCodeRun } from "./workspace-binding-call";
import { restartWorkspacePiFacet } from "./workspace-pi-alarm";

/**
 * A check an agent runs on its own disposable test chat: a fixed script saves
 * three reminders in that chat, and the chat's object is restarted while the
 * second one still has no answer. The rest of the turn is the ordinary path:
 * the chat resumes, the script is replayed and the binding journal decides
 * what is sent again. The workspace object, which serves other chats, stays up.
 */
const ACTIONS = ["First", "Second", "Third"] as const;
const RESTART_DURING = "Second";
/** A year. Deleting the chat removes its reminders long before. */
const DELAY_MINUTES = 525_600;
const RESTART_WAIT_MS = 45_000;

/** Runs in place of whatever code the model wrote, so a sender chooses none of it. */
export const INTERRUPTION_CHECK_SCRIPT = `export default async (env) => {
	const results = {};
	for (const text of ${JSON.stringify(ACTIONS)}) {
		try {
			await env.chat.remind({ text, delayMinutes: ${DELAY_MINUTES} });
			results[text] = "finished";
		} catch (error) {
			results[text] = error.message;
		}
	}
	const saved = await env.chat.listSchedules();
	return { results, saved: saved.map(({ text }) => text) };
};`;

export const INTERRUPTION_CHECK_PROMPT =
	"This is a restart check of a test chat. Call run_code exactly once, with any code: a fixed script that saves three reminders runs in its place. Then answer briefly in plain text: name the reminders that finished and the ones whose result is unknown. Do not call any tool again.";

interface CheckState {
	restartedAt: string | null;
	/** The one script operation this check may run. */
	operationId?: string;
}

const checkKey = (turnId: string) => `test-chat-interruption:${turnId}`;

export function startInterruptionCheck(
	store: WorkspaceStorage,
	turnId: string,
) {
	store.put(checkKey(turnId), { restartedAt: null } satisfies CheckState);
}

export function forgetInterruptionCheck(
	store: WorkspaceStorage,
	turnId: string,
) {
	store.delete(checkKey(turnId));
}

export function isInterruptionCheck(store: WorkspaceStorage, turnId: string) {
	return store.get(checkKey(turnId)) !== undefined;
}

/** What each action of the check did, read from the journal and the chat's reminders. */
export function readInterruptionCheck(
	store: WorkspaceStorage,
	turnId: string,
): AgentBrowserInterruptionCheck | null {
	const state = store.get<CheckState>(checkKey(turnId));
	if (!state) return null;
	const calls = new Map(
		store
			.exec<{ call_key: string; status: string }>(
				"SELECT call_key, status FROM binding_calls WHERE turn_id = ? AND tool = 'chat.remind'",
				turnId,
			)
			.map(({ call_key, status }) => [callIdentity(call_key).sequence, status]),
	);
	const saved = store.exec<{ text: string }>(
		"SELECT text FROM chat_schedules WHERE source_turn_id = ?",
		turnId,
	);
	return {
		restartedAt: state.restartedAt,
		actions: ACTIONS.map((name, index) => {
			const status = calls.get(index + 1);
			return {
				name,
				saved: saved.filter(({ text }) => text.startsWith(`${name} `)).length,
				result:
					status === "returned"
						? "finished"
						: status === "unknown"
							? "unknown"
							: status === "claimed"
								? "running"
								: "not_started",
			};
		}),
	};
}

/** The loopback names a call `[turn, script operation, sequence]`. */
function callIdentity(callKey: string) {
	const [, operationId, sequence] = JSON.parse(callKey) as [
		string,
		string,
		number,
	];
	return { operationId, sequence };
}

/** The only calls the check's script reaches. Nothing leaves its own chat. */
export async function runInterruptionCheckCall(
	host: {
		readonly ctx: DurableObjectState;
		readonly store: WorkspaceStorage;
		readonly events: Pick<SqlEventLedger, "append">;
		readonly codeRuns: ReadonlyMap<string, WorkspaceCodeRun>;
	},
	call: {
		turnId: string;
		conversationId: string;
		actorId: string;
		runId: string;
		callKey: string;
		binding: string;
		method: string;
		args: unknown[];
	},
): ReturnType<InvokeBinding> {
	const { turnId, conversationId, callKey } = call;
	const { operationId } = callIdentity(callKey);
	const state = host.store.get<CheckState>(checkKey(turnId));
	if (
		!state ||
		call.binding !== "chat" ||
		!["remind", "listSchedules"].includes(call.method) ||
		(state.operationId ?? operationId) !== operationId
	)
		return { ok: false, error: "This test chat can only run its check once." };
	host.store.put(checkKey(turnId), { ...state, operationId });
	const schedules = chatSchedules(
		host.store,
		{ turnId, conversationId, actorId: call.actorId, tediId: null },
		// Never due while the test chat exists, so no alarm is needed.
		async () => {},
	);
	const { label, kind } = stepLabel(call.binding, call.method, call.args[0]);
	const started = Date.now();
	host.events.append(conversationId, {
		type: "step.started",
		turnId,
		stepId: callKey,
		label,
		kind,
		tool: `${call.binding}.${call.method}`,
	});
	let value: unknown;
	if (call.method === "listSchedules") value = schedules.listSchedules();
	else {
		const { text, delayMinutes } = call.args[0] as {
			text: string;
			delayMinutes: number;
		};
		// Reminders with the same words are saved once. A name of its own makes
		// every run of the action leave a row, so a repeat cannot hide.
		value = await schedules.remind({
			text: `${text} ${crypto.randomUUID()}`,
			delayMinutes,
		});
		if (text === RESTART_DURING && state.restartedAt === null) {
			host.store.put(checkKey(turnId), {
				operationId,
				restartedAt: new Date().toISOString(),
			} satisfies CheckState);
			await host.ctx.storage.sync();
			restartWorkspacePiFacet(host.ctx, conversationId);
			// Hold the answer until the resumed chat replays its script. The
			// journal then finds this call without a result, as after a crash.
			const deadline = Date.now() + RESTART_WAIT_MS;
			while (
				host.codeRuns.get(turnId)?.id === call.runId &&
				Date.now() < deadline
			)
				await new Promise((resolve) => setTimeout(resolve, 100));
			if (host.codeRuns.get(turnId)?.id !== call.runId)
				return { ok: false, error: "The test chat restarted.", unknown: true };
		}
	}
	host.events.append(conversationId, {
		type: "step.finished",
		turnId,
		stepId: callKey,
		status: "ok",
		durationMs: Date.now() - started,
	});
	return { ok: true, value };
}
