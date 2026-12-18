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
	GPT_6_1_SOL_MODEL,
	GPT_6_1_TERRA_MODEL,
	LLAMA_3_3_70B_INSTRUCT_FP8_FAST_MODEL,
} from "@tedix/api-contract/constants/model-ids";
import {
	type LedgerLesson,
	type LedgerLessonSource,
	type LedgerRowRef,
	REQUEST_INTAKE_SYSTEM_PROMPT,
	REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
	SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
	requestIntakeInput,
	requestReplyReflectorInput,
} from "@tedix/context-core/request-ledger";
import {
	type AgentSessionEventBodyStore,
	hydrateAgentSessionEventBody,
	recordAgentSessionEvents,
} from "@tedix/db/queries/agent-session-requests";
import {
	claimAgentSessionEvent,
	listPendingAgentSessionEvents,
	settleAgentSessionEvent,
} from "@tedix/db/queries/agent-session-event-queue";
import {
	rebuildFailedAgentSession,
	type RebuildFailedAgentSessionParams,
	requeueFailedAgentSessionEvents,
	retryFailedAgentSessionEvents,
} from "@tedix/db/queries/agent-session-retry";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { AgentSessionEventKind } from "@tedix/db/schema/agent-session-requests";
import type { WorkAgentSessionHarness } from "@tedix/db/schema/work-agent-sessions";
import { observeAgentSessionRequests } from "./agent-session-ledger-recording";
import {
	sourceKey,
	type SessionScope,
	writeInferenceDiagnostic,
} from "./agent-session-ledger-scope";
import { reflectAgentSessionRequests } from "./agent-session-ledger-settlement";
import {
	fetchLedgerGatewayCompletion,
	type LedgerGatewayEnv,
} from "./ledger-gateway-completion";
import { type DistillEnv, runDistillModel } from "./lesson-distiller";
import { LEDGER_SUPPORT_SURFACE } from "./request-ledger-verifier";
import {
	skipLedgerInference,
	type LedgerInferenceGateInput,
} from "./ledger-inference-gate";

const MODEL_TIMEOUT_MS = 15_000;
/**
 * Graded on the ledger evaluation cases (18 Nov 2026): gpt-6.1-terra passed
 * every intake repetition and matched gpt-6.1-sol on replies at half the
 * price; it missed one status repetition and more lesson cases, so status,
 * lessons and project routing stay on gpt-6.1-sol.
 */
const TERRA_SURFACES = new Set([
	"agent-session-request-intake",
	"agent-session-request-reply-reflector",
]);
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
				? GPT_6_1_TERRA_MODEL
				: GPT_6_1_SOL_MODEL,
			system,
			prompt,
		});
		if (!response) {
			if (filing) throw new Error("Request filing model transport unavailable");
			return null;
		}
		if (!response.ok) {
			await response.body?.cancel();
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

/**
 * Surfaces {@link workersAiLedgerModel} sends to Tedix's Workers AI binding;
 * bill them with `organizationModelEnv`'s `billWorkersAiSurface`. The other
 * ledger surfaces are admitted Gateway completions.
 */
export const LEDGER_WORKERS_AI_SURFACES = [
	"agent-session-request-observer",
	"agent-session-status-gate",
	"agent-session-lesson-gate",
	LEDGER_SUPPORT_SURFACE,
] as const;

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
					model: LLAMA_3_3_70B_INSTRUCT_FP8_FAST_MODEL,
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
		return skipLedgerInference(env, { ...input, organizationId });
	};
	model.bookkeepingReflectionIdentity = {
		status: GPT_6_1_SOL_MODEL,
		intake: GPT_6_1_TERRA_MODEL,
	};
	model.lessonReflectionIdentity = {
		model: GPT_6_1_SOL_MODEL,
		systemPrompt: SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
	};
	return Object.assign(model, { extractObligations, reflectLessons });
}

/** Store uploaded events as pending, once each. */
export async function acceptAgentSessionEvents(
	db: DbQueryClient,
	input: {
		eventBodies: AgentSessionEventBodyStore;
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
		eventBodies: AgentSessionEventBodyStore;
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
