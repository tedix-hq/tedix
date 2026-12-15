import {
	isScheduledLedgerPrompt,
	parseObservedRequests,
	REQUEST_OBSERVER_SYSTEM_PROMPT,
	requestObserverInput,
} from "@tedix/context-core/request-ledger";
import {
	listAgentSessionRequestProjects,
	recordAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import {
	getPreviousAgentSessionTurn,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import type { LedgerModel } from "./agent-session-request-ledger";
import {
	activeRows,
	normalized,
	refs,
	type SessionScope,
	sourceKey,
} from "./agent-session-ledger-scope";
import { isRunnerLedgerPrompt } from "./runner-ledger-prompts";

export async function observeAgentSessionRequests(
	db: DbQueryClient,
	model: LedgerModel,
	input: SessionScope & {
		message: string;
		sourceAt: string;
		repository: string | null;
		now: string;
	},
): Promise<
	| { status: "unavailable" }
	| {
			status: "recorded";
			recorded: AgentSessionRequestRow[];
			cancelled: number;
	  }
> {
	if (
		isScheduledLedgerPrompt(input.message) ||
		isRunnerLedgerPrompt(input.message)
	)
		return { status: "recorded", recorded: [], cancelled: 0 };
	const previousPrompt = await getPreviousAgentSessionTurn(db, {
		...input,
		before: input.sourceAt,
		kind: "prompt",
	});
	if (previousPrompt === input.message)
		return { status: "recorded", recorded: [], cancelled: 0 };
	const [open, previousTurn] = await Promise.all([
		activeRows(db, input),
		model.reflectReplies
			? getPreviousAgentSessionTurn(db, {
					...input,
					before: input.sourceAt,
				})
			: Promise.resolve(null),
	]);
	const { prompt, byRef } = refs(open);
	const reflectReplies = Boolean(
		model.reflectReplies && (prompt.length > 0 || previousTurn),
	);
	const [raw, replyRaw] = await Promise.all([
		model(
			REQUEST_OBSERVER_SYSTEM_PROMPT,
			requestObserverInput(input.message, prompt),
			"agent-session-request-observer",
		),
		reflectReplies
			? model.reflectReplies!(prompt, input.message, previousTurn)
			: undefined,
	]);
	const observed = parseObservedRequests(raw, new Set(byRef.keys()));
	if (!observed) return { status: "unavailable" };
	if (reflectReplies) {
		const replies = parseObservedRequests(
			replyRaw ?? null,
			new Set(byRef.keys()),
		);
		if (!replies) return { status: "unavailable" };
		observed.answered = replies.answered;
		observed.cancelled = replies.cancelled;
		observed.requests.push(
			...replies.requests.filter((row) => row.kind === "request"),
		);
	}
	const known = new Set(
		open.filter((row) => row.kind !== "ask").map((row) => normalized(row.text)),
	);
	const requests = observed.requests.filter((request) => {
		const key = normalized(request.text);
		if (known.has(key)) return false;
		known.add(key);
		return true;
	});
	const recorded = await recordAgentSessionRequests(db, {
		organizationId: input.organizationId,
		userId: input.userId,
		harness: input.harness,
		sessionKey: input.sessionKey,
		repository: input.repository,
		sourceAt: input.sourceAt,
		sourceKey: await sourceKey([
			input.harness,
			input.sessionKey,
			input.sourceAt,
			input.message,
		]),
		requests,
		now: input.now,
	});
	await routeLedgerRequests(db, model, input, recorded);
	const cancelled = observed.cancelled.flatMap((ref) => {
		const row = byRef.get(ref);
		return row && row.kind !== "ask"
			? [
					{
						id: row.id,
						status: "cancelled" as const,
						evidence: input.message,
					},
				]
			: [];
	});
	const answers = observed.answered.filter(
		({ ref, evidence }) =>
			byRef.get(ref)?.kind === "ask" &&
			Date.parse(byRef.get(ref)!.sourceAt) < Date.parse(input.sourceAt) &&
			evidence.trim().length > 0 &&
			input.message
				.replace(/\s+/g, " ")
				.toLowerCase()
				.includes(evidence.toLowerCase()),
	);
	const supported = reflectReplies
		? new Set(answers.map((answer) => answer.ref))
		: ((await model.verify?.(
				answers.map(({ ref, evidence }) => ({
					ref,
					request: byRef.get(ref)!.text,
					status: "done",
					evidence,
					userReply: true,
				})),
				`USER REPLY:\n${input.message}`,
			)) ?? new Set<string>());
	await updateAgentSessionRequests(db, {
		organizationId: input.organizationId,
		userId: input.userId,
		updates: [
			...cancelled,
			...answers
				.filter(({ ref }) => supported.has(ref))
				.map(({ ref, evidence }) => ({
					id: byRef.get(ref)!.id,
					status: "done" as const,
					evidence,
				})),
		],
		now: input.now,
	});
	return { status: "recorded", recorded, cancelled: cancelled.length };
}

export async function routeLedgerRequests(
	db: DbQueryClient,
	model: LedgerModel,
	scope: SessionScope & { now: string },
	rows: AgentSessionRequestRow[],
) {
	if (!model.routeProjects) return;
	if (model.enqueueFilings)
		return model.enqueueFilings({
			organizationId: scope.organizationId,
			userId: scope.userId,
		});
	const { autoFileRequests } = await import("./request-auto-filing");
	await autoFileRequests(db, model, scope);
	const current = await listAgentSessionRequestProjects(db, {
		organizationId: scope.organizationId,
		userId: scope.userId,
		ids: rows.map((row) => row.id),
	});
	for (const row of rows)
		row.projectId =
			current.find((r) => r.id === row.id)?.projectId ?? row.projectId;
}
