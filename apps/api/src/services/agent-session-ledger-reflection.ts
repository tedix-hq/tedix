import {
	hasLedgerIntake,
	hasPotentialLessonRecovery,
	hasPotentialLessonSuccess,
	parseReflectedLessons,
	parseReflectedNewRows,
	parseReflectedUpdates,
	REQUEST_INTAKE_SYSTEM_PROMPT,
	REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
	requestReflectorInput,
} from "@tedix/context-core/request-ledger";
import {
	AGENT_SESSION_REQUEST_LIST_LIMIT,
	listAgentSessionRequests,
	recordAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import {
	type AgentSessionRequestUpdate,
	getPreviousAgentSessionTurn,
	listRecentAgentSessionTurns,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import {
	hasAgentSessionLessonCoverage,
	recordAgentSessionLessonCoverage,
} from "@tedix/db/queries/agent-session-reflections";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import type { LedgerProcessingModel } from "./agent-session-ledger-model";
import { routeLedgerRequests } from "./agent-session-ledger-recording";
import {
	isReusableLessonReflection,
	reflectSessionBookkeeping,
	reflectSessionLessons,
} from "./agent-session-ledger-reflection-helpers";
import { groupLedgerRequests } from "./agent-session-ledger-request-groups";
import {
	activeRows,
	normalized,
	recordSkippedInference,
	type SessionScope,
	sourceKey,
} from "./agent-session-ledger-scope";
import { reconcileReflectedRequests } from "./agent-session-ledger-settlement";
import { settleRequestsWithCompletedWork } from "./agent-session-request-completion";
import { isRunnerLedgerPrompt } from "./runner-ledger-prompts";

export async function reflectAgentSessionRequests(
	db: DbQueryClient,
	model: LedgerProcessingModel,
	input: SessionScope & {
		sourceEventId?: string;
		turn: string;
		activity: string | null;
		repository: string | null;
		sourceAt: string;
		now: string;
	},
): Promise<
	| { status: "unavailable" }
	| {
			status: "reflected";
			updated: AgentSessionRequestUpdate[];
			recorded: AgentSessionRequestRow[];
			atRisk: number;
	  }
> {
	const [active, resolved, userMessage, recentTurns] = await Promise.all([
		activeRows(db, input),
		listAgentSessionRequests(db, {
			...input,
			statuses: ["done"],
			limit: AGENT_SESSION_REQUEST_LIST_LIMIT,
			newestFirst: true,
		}),
		getPreviousAgentSessionTurn(db, {
			...input,
			before: input.sourceAt,
			kind: "prompt",
		}),
		listRecentAgentSessionTurns(db, { ...input, before: input.sourceAt }),
	]);
	const completed = await settleRequestsWithCompletedWork(db, input, active);
	active.splice(
		0,
		active.length,
		...active.filter((row) => !completed.has(row.id)),
	);
	const { prompt, byRef, openRefs, originGroups } = await groupLedgerRequests(
		db,
		input,
		active,
		resolved,
	);
	const currentSource = `AGENT TURN:\n${input.turn}\nACTIVITY:\n${input.activity ?? ""}`;
	const source = `USER MESSAGE:\n${userMessage ?? ""}\n${currentSource}\nSAVED ROW EVIDENCE:\n${[...active, ...resolved].map((row) => row.evidence ?? "").join("\n")}`;
	const lessonSources = [
		...recentTurns.map(({ id, body, activity }) => ({ id, body, activity })),
		{
			id: input.sourceEventId ?? "",
			body: input.turn,
			activity: input.activity,
		},
	];
	const previousLessonTurn = recentTurns.at(-1);
	const previousLessons = previousLessonTurn?.lessonReflection?.response;
	const previousLessonReflection =
		previousLessons &&
		isReusableLessonReflection(previousLessons, lessonSources)
			? { response: previousLessons }
			: undefined;
	const canReflectLessons = hasPotentialLessonRecovery(lessonSources);
	// Keep every possible failure/fix ID. Only exact repeats without activity or
	// success evidence add no new lesson source; new prose may clarify a recovery.
	const seenRoutineBodies = new Set<string>();
	const coverageSources = lessonSources
		.map(({ id, body, activity }) => ({ id, body, activity }))
		.filter((source) => {
			if (source.activity?.trim() || hasPotentialLessonSuccess(source))
				return true;
			if (seenRoutineBodies.has(source.body)) return false;
			seenRoutineBodies.add(source.body);
			return true;
		});
	const coverageKey =
		canReflectLessons && input.sourceEventId && model.lessonReflectionIdentity
			? await sourceKey([
					JSON.stringify({
						version: 1,
						identity: model.lessonReflectionIdentity,
						repository: input.repository,
						userMessage,
						sources: coverageSources,
					}),
				])
			: null;
	const coveredRecovery = Boolean(
		coverageKey &&
		coverageSources.length < lessonSources.length &&
		(await hasAgentSessionLessonCoverage(db, {
			...input,
			ids: recentTurns.map((s) => s.id),
			inputKey: coverageKey,
		})),
	);
	if (coveredRecovery)
		recordSkippedInference(
			"agent-session-lesson-reflector",
			"covered_recovery",
		);
	if (!canReflectLessons)
		recordSkippedInference(
			"agent-session-lesson-reflector",
			"no_recovery_evidence",
		);
	const skipStatusReflection = active.length === 0;
	if (skipStatusReflection)
		recordSkippedInference("agent-session-request-reflector", "no_active_rows");
	let receiptWrites = Promise.resolve();
	const writeReceipt = (write: () => Promise<void>) => {
		const result = receiptWrites.then(write);
		receiptWrites = result.catch(() => undefined);
		return result;
	};
	const lessonsPending =
		canReflectLessons && !coveredRecovery
			? reflectSessionLessons(
					db,
					model,
					input,
					lessonSources,
					writeReceipt,
					previousLessonReflection,
				)
			: Promise.resolve('{"lessons":[]}');
	const statusPrompt = requestReflectorInput(
		input.turn,
		prompt.slice(0, active.length),
		input.activity ?? "",
		prompt.slice(active.length),
		userMessage ?? "",
		originGroups,
	);
	const [raw, intakeRaw, lessonRaw] = await Promise.all([
		skipStatusReflection
			? Promise.resolve('{"updates":[]}')
			: reflectSessionBookkeeping(
					db,
					model,
					input,
					"status",
					REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
					async () => {
						if (
							model.skipInference &&
							(await model.skipInference({
								surface: "status",
								state: {
									rows: prompt.slice(0, active.length),
									turn: input.turn,
									activity: input.activity,
								},
								rows: prompt.slice(0, active.length),
							}))
						)
							return '{"updates":[]}';
						return model(
							REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
							statusPrompt,
							"agent-session-request-reflector",
						);
					},
					(candidate) =>
						parseReflectedUpdates(candidate, openRefs, source) !== null,
					writeReceipt,
				),
		userMessage && isRunnerLedgerPrompt(userMessage)
			? Promise.resolve('{"new":[]}')
			: reflectSessionBookkeeping(
					db,
					model,
					input,
					"intake",
					REQUEST_INTAKE_SYSTEM_PROMPT,
					() => model.extractObligations(prompt, input.turn, userMessage ?? ""),
					hasLedgerIntake,
					writeReceipt,
				),
		lessonsPending,
	]);
	if (!hasLedgerIntake(intakeRaw)) return { status: "unavailable" };
	const changes = reconcileReflectedRequests(raw, {
		prompt,
		byRef,
		openRefs,
		source,
		currentSource,
		sourceAt: input.sourceAt,
	});
	if (!changes) return { status: "unavailable" };
	const newRows = parseReflectedNewRows(intakeRaw, input.turn);
	await updateAgentSessionRequests(db, {
		organizationId: input.organizationId,
		userId: input.userId,
		updates: changes,
		now: input.now,
	});
	const known = new Set(
		[...active, ...resolved].map((row) => normalized(row.text)),
	);
	const recorded = await recordAgentSessionRequests(db, {
		organizationId: input.organizationId,
		userId: input.userId,
		harness: input.harness,
		sessionKey: input.sessionKey,
		repository: input.repository,
		sourceAt: input.sourceAt,
		sourceKey: await sourceKey([
			"turn",
			input.harness,
			input.sessionKey,
			input.sourceAt,
			input.turn,
		]),
		requests: newRows.filter((row) => !known.has(normalized(row.text))),
		now: input.now,
	});
	await routeLedgerRequests(db, model, input, recorded);
	const atRisk = changes.filter(
		(change) =>
			change.status === "dropped_risk" &&
			active.find((row) => row.id === change.id)?.status !== "dropped_risk",
	).length;
	if (lessonRaw === null)
		throw new Error("Session lesson reflection unavailable");
	if (!Array.isArray(JSON.parse(lessonRaw).lessons))
		throw new Error("Session lesson reflection malformed");
	await model.learn?.(
		parseReflectedLessons(
			lessonRaw,
			input.turn,
			input.activity ?? "",
			lessonSources,
		),
		input,
	);
	if (
		coverageKey &&
		!coveredRecovery &&
		model.learn &&
		isReusableLessonReflection(lessonRaw, lessonSources)
	) {
		await recordAgentSessionLessonCoverage(db, {
			...input,
			id: input.sourceEventId!,
			inputKey: coverageKey,
		});
	}
	return { status: "reflected", updated: changes, recorded, atRisk };
}
