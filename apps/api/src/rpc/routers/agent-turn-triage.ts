/**
 * Agent-turn urgency triage.
 *
 * `triage` scores an agent's message to its operator against the caller's
 * triage questions with a Workers AI Clef decision model; `labelReply`
 * classifies an operator reply into a fixed reply vocabulary. Neither stores
 * anything. A model failure or timeout degrades to `status: "unavailable"`
 * (urgency `later`) instead of an error, so a caller can always proceed.
 *
 * The question set is configuration: a stored `user_configs` row in namespace
 * `work.turn-triage` keyed by the credential-resolved organization (the same
 * per-user-per-tenant shape and revision CAS as `user-settings.ts`) wins, and a
 * missing row uses the current published installation defaults from D1.
 * Invalid configuration never auto-answers a question.
 */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { organizationModelEnv } from "../../services/unrouted-model-egress";
import { implement } from "@orpc/server";
import { agentTurnTriageContract } from "@tedix/api-contract/contracts/agent-turn-triage";
import type { AgentReplyLabel } from "@tedix/api-contract/schemas/agent-reply-draft";
import type { AgentTurnTriagePolicy } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { LearningFeedbackIdempotencyConflictError } from "@tedix/db/queries/learning-feedback-errors";
import { putUserConfig } from "@tedix/db/queries/user-configs";
import { getCaptureHealth } from "@tedix/db/queries/work-items/capture-health";
import { runClef } from "../../lib/clef";
import { startIncrementalLessons } from "../../services/lesson-incremental-dispatch";
import { importAgentSessionDecisions } from "../../services/agent-session-decision-import";
import { observedLearningActor } from "../../services/learning-interaction-recorder";
import { requireOrgId } from "../org-scope";
import {
	getSessionLessons,
	listNotebookLessons,
} from "./agent-session-lessons";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	createReasonedError,
	createUnavailableError,
	ErrorCodes,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { unusedReportNote } from "@tedix/db/queries/read-marks";
import { verifiedActiveWorkActor } from "./work-items-principal";
import {
	AGENT_TURN_TRIAGE_NAMESPACE,
	policyUserId,
	readPolicyState,
	retriageQuestions,
	triage,
} from "./agent-turn-attention";
import {
	getReplyDraftAcceptanceProcedure,
	getReplyDraftLeaderboardProcedure,
	proposeReplyDraft,
	requestReplyDraft,
} from "./agent-turn-reply-draft-dispatch";
import { chooseTool } from "./tool-choice-choose";

const os = implement(agentTurnTriageContract).$context<BaseContext>();
const readOs = os.use(withAuth).use(AUTHZ.messagingRead);
const writeOs = os
	.use(withAuth)
	.use(withAuthorization("tedis:update", "mcp:messaging.write"));

const labelReply = readOs.labelReply.handler(async ({ input, context }) => {
	const organizationId = requireOrgId(context);
	const { policy, defaults } = await readPolicyState(context, organizationId);
	const result = await runClef(
		organizationModelEnv(context.env, context.db, organizationId, {
			admittedElsewhere: true,
		}),
		{
			modelId: policy.model,
			state: {
				agent_last_message: input.turnText,
				operator_reply: input.replyText,
			},
			questions: {
				reply_class: {
					type: "choice",
					instructions: defaults.replyLabel.instructions,
					criteria: defaults.replyLabel.criteria,
				},
			},
			surface: "agent-reply-label",
		},
	);
	const answer = result.ok ? result.answers.reply_class : undefined;
	if (!answer || answer.type !== "choice") {
		return {
			status: "unavailable" as const,
			label: null,
			p: null,
			model: policy.model,
		};
	}
	return {
		status: "ok" as const,
		label: answer.choice as AgentReplyLabel,
		p: answer.probabilities[answer.choice] ?? answer.confidence,
		model: policy.model,
	};
});

const getPolicy = readOs.getPolicy.handler(async ({ context }) => {
	const { defaults: _defaults, ...state } = await readPolicyState(
		context,
		requireOrgId(context),
	);
	return state;
});

const updatePolicy = writeOs.updatePolicy.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const userId = await policyUserId(context, organizationId);
		if (!userId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Triage policy belongs to a Tedix user identity; this credential resolves none",
			);
		}
		const current = await readPolicyState(context, organizationId);
		const policy: AgentTurnTriagePolicy = {
			...input.policy,
			version: current.policy.version + 1,
		};
		const result = await putUserConfig(context.db, {
			userId,
			namespace: AGENT_TURN_TRIAGE_NAMESPACE,
			key: organizationId,
			value: policy as unknown as Record<string, JsonValue>,
			expectedRevision: input.expectedRevision,
		});
		if (!result.ok) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"Triage policy revision compare-and-swap lost against a concurrent write",
				data: {
					expectedRevision: input.expectedRevision,
					currentRevision: result.currentRevision,
				},
			});
		}
		return {
			policy,
			source: "stored" as const,
			revision: result.row.revision,
			updatedAt: result.row.updatedAt ?? null,
		};
	},
);

/** What decision capture recorded for the caller since `since`. */
const getCaptureHealthProcedure = readOs.getCaptureHealth.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Decision-capture health belongs to a Tedix user identity",
			);
		}
		return getCaptureHealth(context.db, {
			orgId,
			userId: actor.id,
			since: input.since,
		});
	},
);

const recordSessionFeedbackProcedure = writeOs.recordSessionFeedback.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = observedLearningActor(context);
		if (actor.actorType !== "user" || !actor.actorId)
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"session_feedback_owner_required",
				"Session feedback requires its signed-in owner",
			);
		const { recordSessionFeedback, SessionFeedbackStepTimeoutError } =
			await import("../../services/session-feedback");
		const { ledgerLessonNoveltyModel } =
			await import("../../services/request-ledger-lessons");
		try {
			return await recordSessionFeedback(
				context.db,
				{ organizationId, ownerUserId: actor.actorId },
				input.candidates,
				ledgerLessonNoveltyModel(
					organizationModelEnv(context.env, context.db, organizationId, {
						admittedElsewhere: true,
					}),
					{ db: context.db, organizationId, ownerUserId: actor.actorId },
					{ reportMissingRate: true },
				),
			);
		} catch (error) {
			// Writes are keyed by a deterministic id, so the caller can retry safely.
			if (error instanceof SessionFeedbackStepTimeoutError)
				throw createUnavailableError(
					"session_feedback_step_timeout",
					`Session feedback step ${error.step} took longer than ${error.budgetMs} ms; retry the same feedback`,
					error.step,
				);
			if (error instanceof LearningFeedbackIdempotencyConflictError)
				throw createError(ErrorCodes.CONFLICT, error.message);
			throw error;
		}
	},
);

const getSessionLessonsProcedure = readOs.getSessionLessons.handler(
	async ({ input, context }) =>
		getSessionLessons(context, requireOrgId(context), input),
);

/** The caller's lessons as one notebook, newest first, with their sources. */
const listLessonsProcedure = readOs.listLessons.handler(
	async ({ input, context }) =>
		listNotebookLessons(context, requireOrgId(context), input.limit),
);

/**
 * Whether delivered lessons reduce repeated corrections: the caller's own
 * sessions (and org-wide ones), delivered vs holdout. Read-only.
 */
const getLessonEffectivenessProcedure = readOs.getLessonEffectiveness.handler(
	async ({ input, context }) => {
		const { readLessonEffectiveness } =
			await import("../../services/lesson-effectiveness");
		return readLessonEffectiveness(context, requireOrgId(context), input.weeks);
	},
);

/**
 * Run the learning-feed miner for the caller's organization now. Writes only
 * that organization's memory, under the same bounds as nightly reflection.
 * Each person's whole decision history is also distilled by a Workflow
 * instance started here (many model calls, one durable step each). That runs
 * on its own schedule, so it never marks this run `inProgress`: a caller that
 * re-asks while `inProgress` would otherwise never see the run finish.
 */
const mineSessionLessonsProcedure = writeOs.mineSessionLessons.handler(
	async ({ context }) => {
		const organizationId = requireOrgId(context);
		// A person's own lessons build on their current ones (a minute or two);
		// without a person, every person's whole history is distilled.
		const actor = observedLearningActor(context);
		if (actor.actorType === "user" && actor.actorId)
			await startIncrementalLessons(context.env, organizationId, actor.actorId);
		else
			try {
				await context.env.MEMORY_REFLECTION_WORKFLOW.create({
					id: `lessons-${organizationId}-${Date.now()}`,
					params: { organizationId, scope: "lessons" as const },
				});
			} catch (error) {
				console.error("[learning-feed] lesson distillation start failed", {
					exception: safeExceptionTopology(error),
				});
			}
		const { mineLearningFeed } =
			await import("../../services/learning-feed-miner");
		const { clefLessonRouter } =
			await import("../../services/learning-feed-routing");
		const { modelLessonDistiller, LEARNING_MODEL_SURFACES } =
			await import("../../services/lesson-distiller");
		const run = mineLearningFeed(context.db, {
			orgId: organizationId,
			route: clefLessonRouter(
				organizationModelEnv(context.env, context.db, organizationId, {
					billWorkersAiSurface: LEARNING_MODEL_SURFACES,
				}),
			),
			distill: modelLessonDistiller(
				organizationModelEnv(context.env, context.db, organizationId, {
					billWorkersAiSurface: LEARNING_MODEL_SURFACES,
				}),
			),
		});
		// Code Mode stops waiting after 15 s; a large run keeps going in the
		// background and the caller is told so instead of seeing a timeout.
		if (!context.waitUntil) return { organizationId, ...(await run) };
		context.waitUntil(run.catch(() => undefined));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finished = await Promise.race([
			run,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), MINE_REPLY_WINDOW_MS);
			}),
		]).finally(() => clearTimeout(timer));
		if (finished) return { organizationId, ...finished };
		return {
			organizationId,
			decisionEventsScanned: 0,
			factsWritten: 0,
			factsSuperseded: 0,
			factsRoutedToTedi: 0,
			factsArchived: 0,
			mistakeEventsRecorded: 0,
			proposalsCreated: 0,
			budgetHit: false,
			note: unusedReportNote("stale lesson window 90 day(s)"),
			inProgress: true,
		};
	},
);
const MINE_REPLY_WINDOW_MS = 10_000;

const importWriteOs = os.use(withAuth).use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"A person imports only their own past session decisions: the handler requires a human identity and derives the personal learning scope from it, never from input",
		},
		"mcp:messaging.write",
	),
);

/** The caller's own past local session decisions → personal learning events. */
const importSessionDecisionsProcedure =
	importWriteOs.importSessionDecisions.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = observedLearningActor(context);
		if (actor.actorType !== "user" || !actor.actorId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Importing session decisions requires a person's identity",
			);
		return importAgentSessionDecisions(context.db, {
			organizationId,
			userId: actor.actorId,
			decisions: input.decisions,
		});
	});

const lessonWriteOs = os
	.use(withAuth)
	.use(withAuthorization("tedis:update", "mcp:memory.write"));
const incidentWriteOs = os
	.use(withAuth)
	.use(withAuthorization("tedis:update", "mcp:work.write"))
	.use(AUTHZ.memoryRead);
const updateLessonTriggers = lessonWriteOs.updateLessonTriggers.handler(
	async ({ context, input }) => {
		const { updateTriggers } =
			await import("../../services/situational-recall");
		return updateTriggers(
			context,
			requireOrgId(context),
			input.lessonId,
			input.triggers,
		);
	},
);
const backfillLessonTriggers = lessonWriteOs.backfillLessonTriggers.handler(
	async ({ context, input }) => {
		const { backfillTriggers } =
			await import("../../services/situational-recall");
		return backfillTriggers(context, requireOrgId(context), input.limit);
	},
);
const recordLessonIncident = incidentWriteOs.recordLessonIncident.handler(
	async ({ context, input }) => {
		const { recordIncident } =
			await import("../../services/situational-recall");
		return recordIncident(context, requireOrgId(context), input);
	},
);
export const agentTurnTriageContractRouter = os.router({
	updateLessonTriggers,
	backfillLessonTriggers,
	recordLessonIncident,
	importSessionDecisions: importSessionDecisionsProcedure,
	retriageQuestions,
	triage,
	labelReply,
	chooseTool,
	getPolicy,
	updatePolicy,
	requestReplyDraft,
	proposeReplyDraft,
	getReplyDraftAcceptance: getReplyDraftAcceptanceProcedure,
	getReplyDraftLeaderboard: getReplyDraftLeaderboardProcedure,
	getCaptureHealth: getCaptureHealthProcedure,
	getSessionLessons: getSessionLessonsProcedure,
	listLessons: listLessonsProcedure,
	recordSessionFeedback: recordSessionFeedbackProcedure,
	getLessonEffectiveness: getLessonEffectivenessProcedure,
	mineSessionLessons: mineSessionLessonsProcedure,
});
