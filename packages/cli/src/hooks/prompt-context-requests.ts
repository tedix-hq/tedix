import type { Delegation } from "../delegation-ledger";
import { harnessOf } from "./agent-status-session";
import {
	answersMessage,
	claimHookAnswers,
	undeliveredAnswers,
} from "./answer-delivery";
import type { Binding } from "./decision-capture-calls";
import {
	captureStatePath,
	claim,
	peek,
	questionPath,
} from "./decision-capture-state";
import { UUID } from "./hook-identifiers";
import type { HookDeps } from "./hook-io";
import { type JsonObject, isObject } from "./hook-json";

/** Request ledger rows named to the agent. */
const REQUEST_LIMIT = 5;
/** Answer text handed over with the prompt, leaving room for the context. */
const ANSWERS_IN_CONTEXT = 3000;
/** Per-turn answer reads: tight and fail-soft. */
const ANSWER_MS = 3000;

/** Lines about the chat's open decision-capture question, or none. Never throws. */
export async function captureContext(
	deps: HookDeps,
	binding: Binding,
	session: string,
): Promise<string[]> {
	try {
		const state = captureStatePath(deps.env, session);
		const question = peek(questionPath(state));
		const requestId = String(question?.requestId ?? "");
		if (!UUID.test(requestId)) return [];
		// Every answer the user gave to this session's questions, not only the newest.
		const answers = await undeliveredAnswers(
			deps,
			binding,
			{ sessionId: session },
			ANSWER_MS,
		);
		if (answers) {
			if (!answers.length) return [];
			const host =
				typeof question?.host === "string"
					? question.host
					: harnessOf(JSON.parse(deps.stdin), deps.env);
			const fresh = await claimHookAnswers(
				deps,
				binding,
				session,
				host,
				state,
				undefined,
				answers,
				ANSWER_MS,
				"prompt_context",
			);
			if (!fresh.length) return [];
			if (fresh.some((answer) => answer.requestId === requestId))
				claim(questionPath(state));
			return [answersMessage(fresh, ANSWERS_IN_CONTEXT)];
		}
		return [];
	} catch {
		return [];
	}
}

/** Delegations the board still reads as open (proposed or accepted). */
export function openDelegations(
	delegations: readonly Delegation[],
	data: JsonObject,
): Delegation[] {
	if (!Array.isArray(data.delegations)) return [];
	const open = new Set(
		data.delegations
			.filter(
				(row: unknown) =>
					isObject(row) &&
					(row.disposition === "proposed" || row.disposition === "accepted"),
			)
			.map((row: JsonObject) => String(row.id).toLowerCase()),
	);
	return delegations.filter((d) => open.has(d.id.toLowerCase()));
}

/** Ids the board reads as completed or cancelled: safe to forget locally. */
export function settledDelegationIds(data: JsonObject): string[] {
	if (!Array.isArray(data.delegations)) return [];
	return data.delegations
		.filter(
			(row: unknown) =>
				isObject(row) &&
				(row.disposition === "completed" || row.disposition === "cancelled"),
		)
		.map((row: JsonObject) => String(row.id));
}

export function delegationLines(
	tasks: readonly Delegation[],
	now: Date,
): string[] {
	const lines: string[] = [];
	if (tasks.length) {
		lines.push(
			`Your open delegations (this session registered them; settle each with tedix work delegate --done <id> --note "<outcome>"):`,
		);
		for (const task of tasks)
			lines.push(
				`- ${task.id.slice(0, 8)} · ${age(task.createdAt, now)} · via ${task.via}${task.to ? ` → ${JSON.stringify(task.to.slice(0, 40))}` : ""} · ${JSON.stringify(task.title.slice(0, 80))}`,
			);
	}
	return lines;
}

const REQUEST_STATUS_RANK: Record<string, number> = {
	open: 0,
	in_progress: 1,
	waiting_on_user: 2,
};

/** Session identity and project are both fences; repository equality is not ownership. */
export function openRequestLines(
	data: JsonObject,
	ledger: {
		session?: string;
		harness?: string;
		repository?: string | null;
		projectId?: string;
	},
	now: Date,
): string[] {
	if (
		!ledger.session ||
		!isObject(data.requests) ||
		!Array.isArray(data.requests.data)
	)
		return [];
	const scoped = data.requests.data.filter(
		(row: unknown): row is JsonObject =>
			isObject(row) &&
			typeof row.text === "string" &&
			String(row.sessionKey).toLowerCase() === ledger.session!.toLowerCase() &&
			(!ledger.harness || row.harness === ledger.harness) &&
			(!row.projectId ||
				!ledger.projectId ||
				row.projectId === ledger.projectId) &&
			(row.kind !== "ask" ||
				!ledger.projectId ||
				row.projectId === ledger.projectId),
	);
	const stale = data.requests.hideStale
		? 0
		: scoped.filter((row: JsonObject) => row.status === "dropped_risk").length;
	const pointer = stale
		? [
				`${stale} stale requests need a decision: Tedix OS → Work → Needs you → Your requests.`,
			]
		: [];
	const rows = scoped
		.filter(
			(row: JsonObject) =>
				row.status in REQUEST_STATUS_RANK &&
				row.verifiedCompletion !== true &&
				row.verificationUnavailable !== true,
		)
		.sort(
			(a: JsonObject, b: JsonObject) =>
				REQUEST_STATUS_RANK[a.status]! - REQUEST_STATUS_RANK[b.status]! ||
				String(a.sourceAt).localeCompare(String(b.sourceAt)),
		);
	if (!rows.length) return pointer;
	const shown = rows.slice(0, REQUEST_LIMIT);
	return [
		`Open requests (${rows.length}${data.requests.complete === false ? "+" : ""}): this session. Cite evidence when finished; asks await the user's reply.`,
		...shown.map(
			(row: JsonObject) =>
				`- ${String(row.status).replace(/_/g, " ")}${row.kind === "ask" ? " · ask" : ""} · ${age(String(row.sourceAt), now)} · ${JSON.stringify(String(row.text).slice(0, 200))}`,
		),
		...(rows.length > shown.length
			? [
					`${rows.length - shown.length} more: Tedix OS → Work → Needs you → Your requests.`,
				]
			: []),
		...pointer,
	];
}

function age(from: string, now: Date): string {
	const minutes = Math.max(0, (now.getTime() - Date.parse(from)) / 60_000);
	if (!Number.isFinite(minutes)) return "?";
	if (minutes < 60) return `${Math.floor(minutes)}m`;
	if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
	return `${Math.floor(minutes / 1440)}d`;
}
