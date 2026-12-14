import { settleRequestsWithCompletedWork } from "./agent-session-request-completion";
import { isRunnerLedgerPrompt } from "./runner-ledger-prompts";
import { assertModelEgressAllowed } from "./unrouted-model-egress";
/**
 * Request ledger for a person's own local agent sessions.
 *
 * The plugin hooks only upload redacted session events: each message the
 * person types (`prompt`) and each agent turn end with a digest of its
 * activity (`turn`). The upload stores them and returns; a background pass
 * ({@link processAgentSessionEvents}) runs them in session order through a
 * small Workers AI observer and separate Gateway status/intake passes, prompted by
 * `@tedix/context-core/request-ledger`, into private ledger rows
 * and status moves. A model failure leaves the event pending for a later pass.
 */

import {
	isScheduledLedgerPrompt,
	hasPotentialLessonRecovery,
	hasPotentialLessonSuccess,
	type LedgerRowRef,
	type LedgerLesson,
	type LedgerLessonSource,
	SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
	REQUEST_INTAKE_SYSTEM_PROMPT,
	requestIntakeInput,
	hasLedgerIntake,
	parseObservedRequests,
	parseLedgerMentions,
	parseLedgerLanes,
	parseReflectedMerges,
	parseReflectedNewRows,
	parseReflectedLessons,
	parseReflectedUpdates,
	REQUEST_OBSERVER_SYSTEM_PROMPT,
	REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
	REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
	requestObserverInput,
	requestReplyReflectorInput,
	requestReflectorInput,
} from "@tedix/context-core/request-ledger";
import {
	AGENT_SESSION_REQUEST_ACTIVE_STATUSES,
	type AgentSessionEventBodyStore,
	hydrateAgentSessionEventBody,
	AGENT_SESSION_REQUEST_LIST_LIMIT,
	listAgentSessionRequestProjects,
	listAgentSessionRequests,
	recordAgentSessionEvents,
	recordAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import {
	type AgentSessionRequestUpdate,
	getPreviousAgentSessionTurn,
	getAgentSessionRequestPrompts,
	listRecentAgentSessionTurns,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import {
	claimAgentSessionEvent,
	listPendingAgentSessionEvents,
	settleAgentSessionEvent,
} from "@tedix/db/queries/agent-session-event-queue";
import {
	getAgentSessionInferenceReflection,
	getAgentSessionLessonReflection,
	hasAgentSessionLessonCoverage,
	recordAgentSessionLessonCoverage,
	recordAgentSessionInferenceReflection,
	recordAgentSessionLessonReflection,
} from "@tedix/db/queries/agent-session-reflections";
import {
	retryFailedAgentSessionEvents,
	requeueFailedAgentSessionEvents,
	rebuildFailedAgentSession,
	type RebuildFailedAgentSessionParams,
} from "@tedix/db/queries/agent-session-retry";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	AgentSessionEventKind,
	AgentSessionRequestRow,
} from "@tedix/db/schema/agent-session-requests";
import type { WorkAgentSessionHarness } from "@tedix/db/schema/work-agent-sessions";
import {
	fetchLedgerGatewayCompletion,
	type LedgerGatewayEnv,
} from "./ledger-gateway-completion";
import { type DistillEnv, runDistillModel } from "./lesson-distiller";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import {
	skipLedgerInference,
	type LedgerInferenceGateInput,
} from "./ledger-inference-gate";

const LEDGER_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const MODEL_TIMEOUT_MS = 15_000;
/**
 * Graded on the ledger evaluation cases (18 Nov 2026): gpt-6.1-terra passed
 * every intake repetition and matched gpt-6.1-sol on replies at half the
 * price; it missed one status repetition and more lesson cases, so status,
 * lessons and project routing stay on gpt-6.1-sol.
 */
const LEDGER_TERRA_MODEL = "gpt-6.1-terra";
const LEDGER_SOL_MODEL = "gpt-6.1-sol";
const TERRA_SURFACES = new Set([
	"agent-session-request-intake",
	"agent-session-request-reply-reflector",
]);
const LEDGER_SILENCE_TURNS = 5;
const LEDGER_DROPPED_ROWS_IN_PROMPT = 40;
const writeInferenceDiagnostic = createTelemetryWriter(
	"agent-session-request-ledger",
);

function recordSkippedInference(
	surface: "agent-session-request-reflector" | "agent-session-lesson-reflector",
	reason: "no_active_rows" | "no_recovery_evidence" | "covered_recovery",
) {
	writeInferenceDiagnostic(() =>
		console.info({
			event: "agent_session.inference_skipped",
			surface,
			reason,
		}),
	);
}

type LedgerEnv = DistillEnv & LedgerGatewayEnv;

async function reflectWithGateway(
	env: LedgerEnv,
	owner: { organizationId: string; userId?: string },
	session: LedgerModel["session"],
	system: string,
	prompt: string,
	surface: string,
): Promise<string | null> {
	// The Gateway completion is admitted: admission picks the payer.
	await assertModelEgressAllowed(env, { admitted: true });
	const filing = surface === "agent-session-project-routing";
	try {
		const response = await fetchLedgerGatewayCompletion(env, {
			organizationId: owner.organizationId,
			userId: owner.userId,
			sessionKey: session
				? `${session.harness}:${session.sessionKey}`
				: undefined,
			source: surface,
			billingSource: "system",
			model: TERRA_SURFACES.has(surface)
				? LEDGER_TERRA_MODEL
				: LEDGER_SOL_MODEL,
			system,
			prompt,
		});
		if (!response) {
			if (filing) throw new Error("Request filing model transport unavailable");
			return null;
		}
		if (!response.ok) {
			if (filing)
				throw new Error(`Request filing model HTTP ${response.status}`);
			return null;
		}
		const result = (await response.json()) as {
			status?: string;
			output?: Array<{
				type: string;
				content?: Array<{ type: string; text?: string }>;
			}>;
		};
		if (result.status !== "completed") {
			if (filing) throw new Error("Request filing model did not complete");
			return null;
		}
		return (
			result.output
				?.filter((item) => item.type === "message")
				.flatMap((item) => item.content ?? [])
				.filter((item) => item.type === "output_text")
				.map((item) => item.text ?? "")
				.join("\n") || null
		);
	} catch (error) {
		if (filing) {
			if (
				error instanceof Error &&
				error.message.startsWith("Request filing model ")
			)
				throw error;
			throw new Error(
				error instanceof Error &&
					["TimeoutError", "AbortError"].includes(error.name)
					? "Request filing model exceeded its 24-second deadline"
					: "Request filing model transport failed",
			);
		}
		return null;
	}
}

export interface LedgerCheck {
	ref: string;
	request: string;
	status: "done" | "dropped_risk";
	evidence: string;
	userReply?: boolean;
}

export interface LedgerModel {
	(system: string, prompt: string, surface: string): Promise<string | null>;
	/** Session whose event is being processed; set per event, read per call. */
	session?: { harness: string; sessionKey: string };
	routeProjects?: boolean;
	enqueueFilings?: (owner: {
		organizationId: string;
		userId: string;
	}) => Promise<void>;
	chooseProject?: (input: {
		context: string;
		projectIds: string[];
		workItemIds: string[];
	}) => Promise<{
		projectId: string;
		confidence: number;
		workItemId?: string | null;
		actionable: boolean;
	}>;
	extractObligations?: (
		rows: LedgerRowRef[],
		turn: string,
		userMessage: string,
	) => Promise<string | null>;
	reflectReplies?: (
		rows: LedgerRowRef[],
		message: string,
		previousTurn?: string | null,
	) => Promise<string | null>;
	verify?: (
		checks: LedgerCheck[],
		source: string,
	) => Promise<ReadonlySet<string>>;
	reflectLessons?: (
		sources: readonly LedgerLessonSource[],
	) => Promise<string | null>;
	bookkeepingReflectionIdentity?: { status: string; intake: string };
	lessonReflectionIdentity?: { model: string; systemPrompt: string };
	skipInference?: (input: LedgerInferenceGateInput) => Promise<boolean>;
	learn?: (
		lessons: LedgerLesson[],
		scope: SessionScope & { sourceAt: string; repository: string | null },
	) => Promise<void>;
}

export interface LedgerProcessingModel extends LedgerModel {
	extractObligations: NonNullable<LedgerModel["extractObligations"]>;
	reflectLessons: NonNullable<LedgerModel["reflectLessons"]>;
}

export function workersAiLedgerModel(
	env: LedgerEnv,
	organizationId: string,
	userId?: string,
): LedgerProcessingModel {
	const model: LedgerModel = (system, prompt, surface) =>
		surface === "agent-session-request-reflector" ||
		surface === "agent-session-request-reply-reflector" ||
		surface === "agent-session-request-intake" ||
		surface === "agent-session-project-routing" ||
		surface === "agent-session-lesson-reflector"
			? reflectWithGateway(
					env,
					{ organizationId, userId },
					model.session,
					system,
					prompt,
					surface,
				)
			: runDistillModel(env, prompt, {
					model: LEDGER_MODEL,
					system,
					surface,
					maxTokens: 2500,
					timeoutMs: MODEL_TIMEOUT_MS,
				});
	const extractObligations: LedgerProcessingModel["extractObligations"] = (
		rows,
		turn,
		userMessage,
	) =>
		model(
			REQUEST_INTAKE_SYSTEM_PROMPT,
			requestIntakeInput(turn, rows, userMessage),
			"agent-session-request-intake",
		);
	model.verify = async (checks, source) => {
		if (!checks.length) return new Set();
		const { verifyLedgerEvidence } = await import("./request-ledger-verifier");
		return verifyLedgerEvidence(env, checks, source);
	};
	model.reflectReplies = (rows, message, previousTurn) =>
		model(
			REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
			requestReplyReflectorInput(message, rows, previousTurn ?? ""),
			"agent-session-request-reply-reflector",
		);
	const reflectLessons: LedgerProcessingModel["reflectLessons"] = (sources) =>
		model(
			SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
			JSON.stringify(sources),
			"agent-session-lesson-reflector",
		);
	model.routeProjects = true;
	model.skipInference = async (input) => {
		await assertModelEgressAllowed(env);
		return skipLedgerInference(
			{ AI: env.AI, AI_GATEWAY_LLM_ID: env.AI_GATEWAY_LLM_ID ?? "" },
			input,
		);
	};
	model.bookkeepingReflectionIdentity = {
		status: LEDGER_SOL_MODEL,
		intake: LEDGER_TERRA_MODEL,
	};
	model.lessonReflectionIdentity = {
		model: LEDGER_SOL_MODEL,
		systemPrompt: SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
	};
	return Object.assign(model, { extractObligations, reflectLessons });
}

interface SessionScope {
	eventBodies?: AgentSessionEventBodyStore;
	organizationId: string;
	userId: string;
	harness: WorkAgentSessionHarness;
	sessionKey: string;
}

function refs(rows: readonly AgentSessionRequestRow[]): {
	prompt: LedgerRowRef[];
	byRef: Map<string, AgentSessionRequestRow>;
} {
	const byRef = new Map<string, AgentSessionRequestRow>();
	const prompt = rows.map((row, index) => {
		const ref = `r${index + 1}`;
		byRef.set(ref, row);
		return {
			ref,
			text: row.text,
			status: row.status,
			kind: row.kind,
			evidence: row.evidence,
			sourceAt: row.sourceAt,
			laneRunning: row.laneRunning,
		};
	});
	return { prompt, byRef };
}

/** The session's newest active rows, oldest first, as the models see them. */
async function activeRows(db: DbQueryClient, scope: SessionScope) {
	const rows = await listAgentSessionRequests(db, {
		...scope,
		statuses: AGENT_SESSION_REQUEST_ACTIVE_STATUSES,
		limit: AGENT_SESSION_REQUEST_LIST_LIMIT,
		newestFirst: true,
	});
	// Long sessions pile up rows already flagged as dropped (160 of 200 in the
	// busiest session on 22 Nov), and every turn paid to resend them. Keep the
	// newest few so a late completion can still close them.
	let dropped = 0;
	return rows
		.filter(
			(row) =>
				row.status !== "dropped_risk" ||
				++dropped <= LEDGER_DROPPED_ROWS_IN_PROMPT,
		)
		.reverse();
}

async function sourceKey(parts: readonly string[]): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(parts.join("\u0000")),
	);
	return [...new Uint8Array(digest)]
		.slice(0, 16)
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

const normalized = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();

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

async function reflectAgentSessionRequests(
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

/** Store uploaded events as pending, once each. */
export async function acceptAgentSessionEvents(
	db: DbQueryClient,
	input: {
		eventBodies?: AgentSessionEventBodyStore;
		organizationId: string;
		userId: string;
		retryFailed?: boolean;
		rebuildFailedSession?: Omit<
			RebuildFailedAgentSessionParams,
			"organizationId" | "userId"
		>;
		events: ReadonlyArray<{
			kind: AgentSessionEventKind;
			harness: WorkAgentSessionHarness;
			sessionKey: string;
			sourceAt: string;
			text: string;
			activity?: string;
			repository?: string;
		}>;
		now: string;
	},
): Promise<{
	accepted: number;
	duplicates: number;
	retried?: number;
	rebuilt?: number;
}> {
	const rebuilt = input.rebuildFailedSession
		? await rebuildFailedAgentSession(db, {
				...input.rebuildFailedSession,
				organizationId: input.organizationId,
				userId: input.userId,
			})
		: undefined;
	if (rebuilt === 0)
		return { accepted: 0, duplicates: input.events.length, rebuilt: 0 };
	const events = await Promise.all(
		input.events.map(async (event) => ({
			harness: event.harness,
			sessionKey: event.sessionKey,
			repository: event.repository || null,
			kind: event.kind,
			body: event.text,
			activity: event.activity || null,
			sourceAt: event.sourceAt,
			sourceKey: await sourceKey([
				event.kind,
				event.harness,
				event.sessionKey,
				event.sourceAt,
				event.text,
			]),
		})),
	);
	const accepted = await recordAgentSessionEvents(db, {
		eventBodies: input.eventBodies,
		organizationId: input.organizationId,
		userId: input.userId,
		events,
		now: input.now,
	});
	// A new event retries its session's failed ones first, in order.
	if (accepted)
		for (const session of new Map(
			events.map((event) => [`${event.harness}\n${event.sessionKey}`, event]),
		).values())
			await requeueFailedAgentSessionEvents(db, {
				organizationId: input.organizationId,
				userId: input.userId,
				session,
				now: input.now,
			});
	const retried = input.retryFailed
		? await retryFailedAgentSessionEvents(db, {
				organizationId: input.organizationId,
				userId: input.userId,
				sourceKeys: events.map((event) => event.sourceKey),
			})
		: undefined;
	return {
		accepted,
		duplicates: events.length - accepted,
		...(retried === undefined ? {} : { retried }),
		...(rebuilt === undefined ? {} : { rebuilt }),
	};
}

/** Error class and code only: a message can quote the event body. */
function failureReason(error: unknown): string {
	if (!(error instanceof Error)) return "unknown_error";
	const code =
		(error as { code?: unknown }).code ??
		/^[A-Z][A-Z0-9_]{2,39}(?=:)/.exec(error.message)?.[0];
	return typeof code === "string" || typeof code === "number"
		? `${error.name}:${String(code).slice(0, 40)}`
		: error.name;
}

/** Maximum events per background pass. */
export const EVENTS_PER_PASS = 4;

/**
 * Process the caller's pending events oldest first: a `prompt` through the
 * observer, a `turn` through the reflector. Each event is claimed first, so
 * two passes never process it twice; a model failure leaves it pending for a
 * later pass (failed after three attempts). A failed event gets one more
 * attempt an hour later, for three days. Returns events processed.
 */
export async function processAgentSessionEvents(
	db: DbQueryClient,
	model: LedgerProcessingModel,
	owner: {
		organizationId: string;
		userId: string;
		eventBodies?: AgentSessionEventBodyStore;
	},
	options: {
		limit?: number;
		now?: () => string;
		onRecorded?: (scope: SessionScope & { sourceAt: string }) => Promise<void>;
	} = {},
): Promise<number> {
	const now = options.now ?? (() => new Date().toISOString());
	let processed = 0;
	await requeueFailedAgentSessionEvents(db, { ...owner, now: now() });
	for (let index = 0; index < (options.limit ?? EVENTS_PER_PASS); index++) {
		const [stored] = await listPendingAgentSessionEvents(db, {
			...owner,
			limit: 1,
			now: now(),
		});
		if (!stored) break;
		const event = { ...stored };
		const claimed = await claimAgentSessionEvent(db, {
			...owner,
			id: event.id,
			now: now(),
		});
		if (!claimed) break;
		const scope = {
			...owner,
			harness: event.harness,
			sessionKey: event.sessionKey,
		};
		model.session = { harness: event.harness, sessionKey: event.sessionKey };
		let ok = false;
		let reason = "model_unavailable";
		try {
			Object.assign(event, await hydrateAgentSessionEventBody(stored, owner));
			const result =
				event.kind === "prompt"
					? await observeAgentSessionRequests(db, model, {
							...scope,
							message: event.body,
							sourceAt: event.sourceAt,
							repository: event.repository,
							now: now(),
						})
					: await reflectAgentSessionRequests(db, model, {
							...scope,
							sourceEventId: event.id,
							turn: event.body,
							activity: event.activity,
							repository: event.repository,
							sourceAt: event.sourceAt,
							now: now(),
						});
			ok = result.status !== "unavailable";
			if (ok)
				await options.onRecorded?.({ ...scope, sourceAt: event.sourceAt });
		} catch (error) {
			ok = false;
			reason = failureReason(error);
		}
		if (!ok)
			writeInferenceDiagnostic(() =>
				console.warn({
					event: "agent_session_events.attempt_failed",
					eventId: event.id,
					kind: event.kind,
					harness: event.harness,
					bodyBytes: new TextEncoder().encode(event.body).length,
					reason,
				}),
			);
		await settleAgentSessionEvent(db, {
			...owner,
			id: event.id,
			processed: ok,
			now: now(),
		});
		if (ok) processed++;
		else break;
	}
	return processed;
}

async function routeLedgerRequests(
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
