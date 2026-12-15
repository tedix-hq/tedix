import {
	hasLedgerIntake,
	hasPotentialLessonRecovery,
	hasPotentialLessonSuccess,
	type LedgerLessonSource,
	parseLedgerLanes,
	parseLedgerMentions,
	parseReflectedLessons,
	parseReflectedMerges,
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
	getAgentSessionRequestPrompts,
	getPreviousAgentSessionTurn,
	listRecentAgentSessionTurns,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import {
	getAgentSessionInferenceReflection,
	getAgentSessionLessonReflection,
	hasAgentSessionLessonCoverage,
	recordAgentSessionInferenceReflection,
	recordAgentSessionLessonCoverage,
	recordAgentSessionLessonReflection,
} from "@tedix/db/queries/agent-session-reflections";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import { settleRequestsWithCompletedWork } from "./agent-session-request-completion";
import type { LedgerProcessingModel } from "./agent-session-request-ledger";
import { routeLedgerRequests } from "./agent-session-ledger-recording";
import {
	activeRows,
	normalized,
	recordSkippedInference,
	refs,
	type SessionScope,
	sourceKey,
	writeInferenceDiagnostic,
} from "./agent-session-ledger-scope";
import { isRunnerLedgerPrompt } from "./runner-ledger-prompts";

const LEDGER_SILENCE_TURNS = 5;

function isReusableLessonReflection(
	raw: string,
	sources: readonly LedgerLessonSource[],
): boolean {
	try {
		const lessons = JSON.parse(raw)?.lessons;
		return (
			Array.isArray(lessons) &&
			parseReflectedLessons(raw, "", "", sources).length === lessons.length
		);
	} catch {
		return false;
	}
}

async function reflectSessionLessons(
	db: DbQueryClient,
	model: LedgerProcessingModel,
	input: SessionScope & { sourceEventId?: string; repository: string | null },
	sources: readonly LedgerLessonSource[],
	writeReceipt: (write: () => Promise<void>) => Promise<void>,
	previous?: { response: string },
): Promise<string | null> {
	const receipt =
		input.sourceEventId && model.lessonReflectionIdentity
			? {
					...input,
					id: input.sourceEventId,
					inputKey: await sourceKey([
						JSON.stringify({
							version: 1,
							identity: model.lessonReflectionIdentity,
							repository: input.repository,
							sources,
						}),
					]),
				}
			: null;
	if (receipt) {
		const saved = await getAgentSessionLessonReflection(db, receipt);
		if (saved !== null && isReusableLessonReflection(saved, sources)) {
			writeInferenceDiagnostic(() =>
				console.info({
					event: "agent_session.inference_reused",
					surface: "agent-session-lesson-reflector",
					reason: "same_event_input",
				}),
			);
			return saved;
		}
	}
	if (!previous && model.skipInference)
		writeInferenceDiagnostic(() =>
			console.info({
				event: "agent_session.inference_gate",
				surface: "lesson",
				decision: "called",
				reason: "no_previous_reflection",
				latencyMs: 0,
				requests: 0,
			}),
		);
	const skip =
		previous &&
		(await model.skipInference?.({
			surface: "lesson",
			state: { previous, current: sources.at(-1) },
		}));
	const raw = skip ? '{"lessons":[]}' : await model.reflectLessons(sources);
	if (!receipt || raw === null) return raw;
	// Never checkpoint candidates the evidence parser would discard.
	if (!isReusableLessonReflection(raw, sources)) return raw;
	await writeReceipt(() =>
		recordAgentSessionLessonReflection(db, { ...receipt, response: raw }),
	);
	return raw;
}

async function reflectSessionBookkeeping(
	db: DbQueryClient,
	model: LedgerProcessingModel,
	input: SessionScope & {
		sourceEventId?: string;
		turn: string;
		activity: string | null;
		repository: string | null;
		sourceAt: string;
	},
	phase: "status" | "intake",
	systemPrompt: string,
	reflect: () => Promise<string | null>,
	reusable: (raw: string) => boolean,
	writeReceipt: (write: () => Promise<void>) => Promise<void>,
): Promise<string | null> {
	const receipt =
		input.sourceEventId && model.bookkeepingReflectionIdentity
			? {
					...input,
					id: input.sourceEventId,
					phase,
					inputKey: await sourceKey([
						JSON.stringify({
							version: 1,
							model: model.bookkeepingReflectionIdentity[phase],
							systemPrompt,
							repository: input.repository,
							turn: input.turn,
							activity: input.activity,
							sourceAt: input.sourceAt,
						}),
					]),
				}
			: null;
	if (receipt) {
		const saved = await getAgentSessionInferenceReflection(db, receipt);
		if (saved !== null && reusable(saved)) {
			writeInferenceDiagnostic(() =>
				console.info({
					event: "agent_session.inference_reused",
					surface: `agent-session-request-${phase}`,
					reason: "same_event_input",
				}),
			);
			return saved;
		}
	}
	const raw = await reflect();
	if (receipt && raw !== null && reusable(raw))
		await writeReceipt(() =>
			recordAgentSessionInferenceReflection(db, {
				...receipt,
				response: raw,
			}),
		);
	return raw;
}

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
	const { prompt, byRef } = refs([...active, ...resolved]);
	const origins = await getAgentSessionRequestPrompts(db, {
		...input,
		ids: active
			.filter(
				(row) =>
					row.kind === "request" ||
					row.kind === "question" ||
					row.kind === "decision" ||
					row.kind === "idea" ||
					row.kind === "issue",
			)
			.map((row) => row.id),
	});
	const originById = new Map(origins.map(({ id, message }) => [id, message]));
	const scopes = new Map<string, string[]>();
	for (const [index, row] of active.entries()) {
		const message = originById.get(row.id);
		if (!message) continue;
		const ref = prompt[index]!.ref;
		const group = scopes.get(message) ?? [];
		group.push(ref);
		scopes.set(message, group);
	}
	const openRefs = new Set(
		prompt.slice(0, active.length).map((row) => row.ref),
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
		[...scopes]
			.map(([message, refs]) => `${refs.join(", ")}:\n${message}`)
			.join("\n\n"),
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
	// Evidence may come from the turn or from its activity (a tool result).
	const reflected = parseReflectedUpdates(raw, openRefs, source);
	if (!reflected) return { status: "unavailable" };
	const currentRefs = new Set(
		(parseReflectedUpdates(raw, openRefs, currentSource) ?? []).map(
			(update) => update.ref,
		),
	);
	const updated = reflected.flatMap((update) => {
		const row = byRef.get(update.ref)!;
		if (row.status === update.status && !currentRefs.has(update.ref)) return [];
		const obsoleteUiChoice =
			update.status === "cancelled" &&
			update.operational &&
			row.kind === "ask" &&
			/\b(tabs?|panels?|layout|navigation|sidebar)\b/i.test(row.text) &&
			!/\b(approv\w*|auth\w*|consent|permission|credentials?|passwords?|tokens?|keys?|publish\w*|send|delete|archive|budget|billing|payment|pricing|legal|licen[cs]e|identity|access|public|private|personal|rules?|policy|policies|accept|reject|trust|logins?|sessions?|limits?|rates?)\b/i.test(
				row.text,
			);
		if (update.status === "cancelled" && !obsoleteUiChoice) return [];
		if (
			row.kind === "ask" &&
			!obsoleteUiChoice &&
			(update.status !== "done" ||
				!update.operational ||
				/\b(approv\w*|authoriz\w*|consent|permission|credentials?|tokens?|keys?|decide|choose|whether|publish\w*|send|delete|remove)\b/i.test(
					row.text,
				))
		)
			return [];

		return [{ id: row.id, status: update.status, evidence: update.evidence }];
	});
	const merges = parseReflectedMerges(raw, prompt);
	const mergedIds = new Set(merges.map((merge) => byRef.get(merge.ref)!.id));
	const changes: AgentSessionRequestUpdate[] = [
		...updated.filter((update) => !mergedIds.has(update.id)),
		...merges.map((merge) => ({
			id: byRef.get(merge.ref)!.id,
			status: "cancelled" as const,
			evidence: `Merged into ${byRef.get(merge.into)!.id}: ${merge.evidence}`,
		})),
	];
	const mentioned = parseLedgerMentions(raw, openRefs, currentSource);
	const newRows = parseReflectedNewRows(intakeRaw, input.turn);
	const changeById = new Map(changes.map((change) => [change.id, change]));
	const lanes = parseLedgerLanes(raw, openRefs, currentSource);
	for (const [ref, row] of byRef) {
		if (
			!openRefs.has(ref) ||
			(row.lastReflectedAt &&
				Date.parse(row.lastReflectedAt) >= Date.parse(input.sourceAt))
		)
			continue;
		const lane = lanes.get(ref);
		const inheritedRunning = merges.some(
			(merge) => merge.into === ref && byRef.get(merge.ref)?.laneRunning,
		);
		const running = lane?.running ?? (row.laneRunning || inheritedRunning);
		const changed = changeById.get(row.id);
		const touched = mentioned.has(ref) || currentRefs.has(ref) || Boolean(lane);
		const count = touched ? 0 : row.turnsUnaddressed + 1;
		const atRisk =
			!changed &&
			row.kind !== "ask" &&
			row.kind !== "open_loop" &&
			row.status !== "waiting_on_user" &&
			count >= LEDGER_SILENCE_TURNS &&
			!running;
		const change: AgentSessionRequestUpdate = changed ?? {
			id: row.id,
			status: atRisk ? "dropped_risk" : row.status,
			evidence:
				lane?.evidence ??
				mentioned.get(ref) ??
				(atRisk
					? (row.evidence ??
						`${count} turns without mention; no running lane for request: "${row.text}"`)
					: null),
		};
		change.turnsUnaddressed = touched || changed ? 0 : count;
		change.laneRunning =
			change.status === "done" || change.status === "cancelled"
				? false
				: running;
		change.lastReflectedAt = input.sourceAt;
		if (!changed) changes.push(change);
	}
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
