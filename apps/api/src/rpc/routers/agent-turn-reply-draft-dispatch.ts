/**
 * Reply drafting (`requestReplyDraft`, `proposeReplyDraft`,
 * `getReplyDraftAcceptance`): the target user of a quiet (`later`, no urgent
 * labels) decision-capture question may ask for a tedi-drafted reply
 * proposal. The first attempt goes to the organization tedi that clearly owns
 * the question's subject (lesson routing's Clef classifier, with a lower threshold), the
 * policy's drafting tedi otherwise; a routed attempt queues a delayed drafter
 * fallback that runs only if no draft landed in time. The request starts one
 * `tedi_turn` per attempt (dispatched
 * directly, the automation queue as fallback) with the board context inlined,
 * so the tedi's only tool call stores its proposal with `proposeReplyDraft`
 * (a failed attempt may be re-requested, bounded), and the
 * server decides its delivery once ({@link decideReplyDraftDelivery}):
 * `review` drafts wait for the user to accept, edit, or replace them (cited in
 * response metadata, which is what acceptance is measured from); `auto`
 * drafts may be sent without review under the policy's `autoSend` guardrails
 * and its Clef `deliveryGate` (`services/reply-draft-gate.ts`).
 * The drafting prompt is the versioned `replyDraft` block of the D1 publication.
 */

import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { organizationModelEnv } from "../../services/unrouted-model-egress";
import { needsHumanWorkAttention } from "@tedix/api-contract/utils/human-only-ask";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { learningAutoReadiness } from "@tedix/api-contract/utils/decision-learning";
import {
	readDecisionLearning,
	readDraftPreferences,
} from "../../services/decision-learning";
import { implement } from "@orpc/server";
import { agentTurnTriageContract } from "@tedix/api-contract/contracts/agent-turn-triage";
import {
	AGENT_REPLY_STEER_TURN_TYPE,
	type AgentReplyDeliveryGateResult,
	type AgentReplyDraftDelivery,
	type AgentReplyDraftIneligibleReason,
	type AgentTurnAttentionKind,
	type AgentTurnTriagePolicy,
	type AgentTurnSteeringPolicy,
} from "@tedix/api-contract/schemas/agent-turn-triage";
import {
	type AutomationEvent,
	AutomationEventSchema,
} from "@tedix/api-contract/schemas/automation-events";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getSkillEntryForMcp } from "@tedix/db/queries/cognitive/skill-crud";
import { getChatDispatchMappingByIdempotencyKey } from "@tedix/db/queries/kernel-runtime-events";
import {
	getTediByIdForOrganization,
	getTedisByOrganization,
} from "@tedix/db/queries/tedis";
import { listLearningInteractions } from "@tedix/db/queries/learning-feedback";
import { learnedClassDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import { listWorkAgentSessions } from "@tedix/db/queries/work-agent-sessions";
import {
	getWorkItemById,
	listWorkItems,
} from "@tedix/db/queries/work-items/work-item-reads";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import {
	countConsecutiveAutoReplies,
	getLatestReplyDraft,
	getReplyDraftAcceptance,
	getReplyDraftLeaderboard,
	insertReplyDraft,
} from "@tedix/db/queries/work-items/reply-drafts";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscriptions";
import { readReplyDraftLevels } from "../../services/reply-draft-career";
import { buildReplyDraftExamplesBlock } from "../../services/reply-draft-examples";
import { evaluateReplyDraftGate } from "../../services/reply-draft-gate";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { rethrowWorkControlError } from "./work-items/policy-helpers";
import {
	askedAttention,
	attentionKindOf,
	DECISION_CAPTURE_SCHEMA,
	type InteractionRow,
	isOffTrack,
	oneLine,
	PROMPT_TEXT_LIMIT,
	readPolicyStateFor,
	recordedAskProbability,
	recordedLabel,
	steeringOf,
	steeringVerdict,
} from "./agent-turn-attention";

const os = implement(agentTurnTriageContract).$context<BaseContext>();
const readOs = os.use(withAuth).use(AUTHZ.messagingRead);

/** The scope a tedi needs to store a reply draft (`proposeReplyDraft`). */
const REPLY_DRAFT_WRITE_SCOPE = "mcp:messaging.write";
const draftWriteOs = os.use(withAuth).use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Reply drafts are bound to one question: only its target user may request one and only the target's configured drafting tedi may propose one; handlers revalidate the active actor and the DB insert guard rechecks question, org, and tedi",
		},
		REPLY_DRAFT_WRITE_SCOPE,
	),
);

const REPLY_DRAFT_SOURCE = "reply-draft";
const PEER_SESSION_LIMIT = 10;
const BOARD_ITEM_LIMIT = 10;
const SKILL_TEXT_LIMIT = 6_000;
/** Drafting turns per question: the first plus two re-requests. */
export const REPLY_DRAFT_MAX_ATTEMPTS = 3;
/** A re-request may start a new attempt once the previous dispatch is this old. */
export const REPLY_DRAFT_RETRY_AFTER_MS = 2 * 60_000;
/**
 * A question routed to its owning tedi is drafted by the configured drafter
 * instead when the owner has stored no draft this long after the request.
 * The owner drafts on the drafter's fast model, so this rarely fires.
 */
export const REPLY_DRAFT_OWNER_TIMEOUT_S = 25;
/**
 * The owner classifier's pick drafts the reply at or above this probability.
 * Lower than lesson routing's ROUTE_THRESHOLD: a wrong owner here only drafts
 * a reply the user still reviews or the gate checks, while a wrong lesson
 * owner writes into that tedi's memory. "No owner" is one of the options, so
 * a tedi picked over it with a majority is a fair owner.
 */
export const REPLY_DRAFT_ROUTE_THRESHOLD = 0.5;

/** The tedi that drafts first: the classifier's pick, when sure enough. */
export function replyDraftOwnerFrom(routing: {
	choiceTediId: string | null;
	probability: number | null;
}): string | null {
	return routing.choiceTediId &&
		(routing.probability ?? 0) >= REPLY_DRAFT_ROUTE_THRESHOLD
		? routing.choiceTediId
		: null;
}

/**
 * Why a question cannot be drafted, from the question alone. Mirrors the
 * migration's insert guard: a draft is only ever proposed for an open,
 * user-targeted decision-capture question whose triage succeeded as `later`
 * with no urgent labels. Untriaged or unavailable triage is never drafted.
 */
export function replyDraftQuestionIneligibility(
	row: InteractionRow,
	observedAt: string,
): AgentReplyDraftIneligibleReason | null {
	if (
		row.status !== "open" ||
		(row.expiresAt !== null && row.expiresAt <= observedAt)
	)
		return "not_open";
	if (row.kind !== "question" || row.targetType !== "user")
		return "not_question";
	const metadata = row.metadata as Record<string, unknown>;
	if (metadata.schema !== DECISION_CAPTURE_SCHEMA)
		return "not_decision_capture";
	const triage = metadata.triage;
	if (!isRecord(triage) || triage.status !== "ok") return "untriaged";
	if (triage.urgency !== "later" || needsHumanWorkAttention(row))
		return "urgent";
	if (
		triage.urgentLabels !== undefined &&
		(!Array.isArray(triage.urgentLabels) || triage.urgentLabels.length > 0)
	)
		return "urgent";
	return null;
}

/** Answer metadata `source` of a question triage closed as acknowledged. */
const TRIAGE_FYI_SOURCE = "triage-fyi";
const TRIAGE_FYI_BODY =
	"Acknowledged (fyi): a status update that asks nothing; closed by triage.";

/**
 * True for a quiet question whose captured turn asked the user for nothing:
 * triage recorded an `asks_user` probability below the needs-you threshold
 * and no policy label (blocker, human-only step, risky action) reached its
 * urgent threshold. `scoreTriage` reports such a turn `later` with no urgent
 * labels whatever the other labels said, so they are read again here: a
 * flagged turn keeps its draft. A turn without a recorded ask is not FYI.
 */
function isFyiTurn(
	policy: AgentTurnTriagePolicy,
	metadata: unknown,
	defaults: AgentTurnDefaults,
): boolean {
	const asks = recordedAskProbability(metadata, defaults);
	if (asks === null || attentionKindOf(asks, defaults) !== "fyi") return false;
	return policy.questions.every(
		(question) =>
			(recordedLabel(metadata, question.id) ?? 0) < question.urgentWhen.gte,
	);
}

/**
 * Close an FYI question at once as acknowledged, in the asked user's name
 * (the response insert guard admits only the target user, or a tedi's auto
 * draft) and traced to triage (`source: "triage-fyi"`). The answer carries
 * `delivery: "none"`, so it is ledgered as settled with no channel: the
 * asking session is never woken for it and it never reaches the inbox.
 * Not a draft: the leaderboard and acceptance counts never see it. False
 * when the question was answered or closed meanwhile.
 */
async function acknowledgeFyiQuestion(
	context: BaseContext,
	actor: { type: "user"; id: string },
	request: InteractionRow,
	now: string,
): Promise<boolean> {
	const metadata = request.metadata as Record<string, unknown>;
	try {
		const response = await respondToWorkInteraction(context.db, {
			id: crypto.randomUUID(),
			orgId: request.orgId,
			interactionId: request.id,
			expectedVersion: request.version,
			responder: actor,
			responseKind: "answer",
			body: TRIAGE_FYI_BODY,
			resolvesRequest: true,
			metadata: {
				source: TRIAGE_FYI_SOURCE,
				delivery: "none",
				...(typeof metadata.sessionId === "string"
					? { sessionId: metadata.sessionId }
					: {}),
				...(typeof metadata.host === "string" ? { host: metadata.host } : {}),
			},
			now,
		});
		await publishMcpInteractionResponse(context.env, {
			organizationId: request.orgId,
			requestId: request.id,
			responseId: response.id,
			respondedAt: response.respondedAt,
		});
		return true;
	} catch (error) {
		console.warn("triage-fyi acknowledge skipped", {
			requestId: request.id,
			exception: safeExceptionTopology(error),
		});
		return false;
	}
}

async function activeDraftingTedi(
	context: BaseContext,
	policy: AgentTurnTriagePolicy,
	organizationId: string,
) {
	const tediId = policy.drafting.tediId;
	if (!tediId) return null;
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		organizationId,
	);
	return tedi && tedi.status === "active" && tedi.retiredAt === null
		? tedi
		: null;
}

/** The drafter's own model for an owner's drafting turn; null keeps the owner's. */
async function drafterTurnModel(
	context: BaseContext,
	drafter: NonNullable<Awaited<ReturnType<typeof activeDraftingTedi>>>,
) {
	try {
		const { tediChatTurnModel } =
			await import("../../lib/tedi-model-overrides");
		return await tediChatTurnModel(context.db, drafter);
	} catch (error) {
		console.warn("reply-draft drafter model unavailable", {
			tediId: drafter.id,
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}

type BoardItem = Pick<
	WorkItem,
	"id" | "title" | "description" | "disposition" | "priority" | "projectId"
>;

/**
 * The board context a drafting turn needs, read server-side so the tedi makes
 * no reads of its own: the linked Work Item and up to
 * {@link BOARD_ITEM_LIMIT} accepted Work Items of the question's project.
 */
export function renderReplyDraftBoard(params: {
	linked: BoardItem | null;
	projectId: string | null;
	accepted: readonly BoardItem[];
}): string {
	const lines: string[] = [];
	const { linked } = params;
	if (linked) {
		lines.push(
			`Linked Work Item ${linked.id} [${linked.disposition}, ${linked.priority}]: ${oneLine(linked.title, 200)}`,
		);
		if (linked.description?.trim()) {
			lines.push(`  ${oneLine(linked.description, 600)}`);
		}
	} else {
		lines.push("Linked Work Item: none");
	}
	if (!params.projectId) {
		lines.push("Accepted project Work Items: no project");
		return lines.join("\n");
	}
	const accepted = params.accepted
		.filter((item) => item.id !== linked?.id)
		.slice(0, BOARD_ITEM_LIMIT);
	lines.push(`Accepted Work Items of project ${params.projectId}:`);
	if (accepted.length === 0) lines.push("- none");
	for (const item of accepted) {
		lines.push(`- ${item.id} [${item.priority}]: ${oneLine(item.title, 160)}`);
	}
	return lines.join("\n");
}

/** Render one immutable published drafting-prompt snapshot. */
export function renderReplyDraftPrompt(
	defaults: AgentTurnDefaults,
	params: {
		request: Pick<
			InteractionRow,
			"id" | "subject" | "prompt" | "workItemId" | "projectId"
		>;
		sessions: ReadonlyArray<{ label: string; state: string; summary: string }>;
		skillSlug?: string;
		/** The drafting skill's body, read server-side; absent when unavailable. */
		skillContent?: string | null;
		/** The rendered board block ({@link renderReplyDraftBoard}). */
		board?: string;
		turnTypeChoices?: readonly string[];
		/** The user's past replies block; placed at `{{examples}}`, else after the sessions. */
		examples?: string;
		/** Whether the turn asks the user for something; omitted when not judged. */
		attention?: AgentTurnAttentionKind | null;
		/** The steering instruction of an off-track turn; replaces the turn kind. */
		steer?: string | null;
	},
): string {
	const prompt =
		params.request.prompt.length > PROMPT_TEXT_LIMIT
			? `${params.request.prompt.slice(0, PROMPT_TEXT_LIMIT)}\n[truncated]`
			: params.request.prompt;
	const sessions =
		params.sessions.length > 0
			? params.sessions
					.slice(0, PEER_SESSION_LIMIT)
					.map(
						(session) =>
							`- ${oneLine(session.label || "(unlabelled)", 80)} [${session.state}]: ${oneLine(session.summary, 240)}`,
					)
					.join("\n")
			: "- none reported";
	const values: Record<string, string> = {
		requestId: params.request.id,
		subject: oneLine(params.request.subject, 300),
		workItemId: params.request.workItemId ?? "none",
		projectId: params.request.projectId ?? "none",
		prompt,
		sessions,
		board: params.board?.trim() || "unavailable; draft from the question alone",
		skill: renderSkillBlock(params.skillSlug, params.skillContent),
		turnKind:
			params.steer ??
			(params.attention ? defaults.attention.turnKind[params.attention] : ""),
		turnTypeChoices: params.turnTypeChoices?.length
			? params.turnTypeChoices.join(", ")
			: "a short label you choose, such as approval, continue, status, correction",
	};
	const examples = params.examples ?? "";
	const lines = defaults.replyDraft.lines;
	const placed = lines.some((line) => line.includes("{{examples}}"));
	const anchor = placed
		? -1
		: lines.findIndex((line) => line.includes("{{sessions}}"));
	return lines
		.flatMap((line, index) => {
			const rendered = line.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
				key === "examples"
					? examples
					: key in values
						? (values[key] as string)
						: match,
			);
			return index === anchor && examples
				? [rendered, "", examples]
				: [rendered];
		})
		.concat(anchor === -1 && !placed && examples ? ["", examples] : [])
		.join("\n");
}

function renderSkillBlock(
	slug: string | undefined,
	content: string | null | undefined,
): string {
	if (!slug) return "(No drafting skill is configured.)";
	const body = content?.trim();
	if (!body) {
		return `(The drafting skill "${slug}" is unavailable; use the style below.)`;
	}
	const bounded =
		body.length > SKILL_TEXT_LIMIT
			? `${body.slice(0, SKILL_TEXT_LIMIT)}\n[truncated]`
			: body;
	return `Drafting skill "${slug}"; follow it where it differs from the style below:\n<<<\n${bounded}\n>>>`;
}

/** The board block for a drafting prompt; a read failure drafts without it. */
async function replyDraftBoard(
	context: BaseContext,
	orgId: string,
	request: InteractionRow,
): Promise<string> {
	try {
		const listAccepted = (projectId: string | null) =>
			projectId
				? listWorkItems(context.db, {
						orgId,
						projectId,
						disposition: "accepted",
						limit: BOARD_ITEM_LIMIT + 1,
					})
				: Promise.resolve([]);
		const readLinked = request.workItemId
			? getWorkItemById(context.db, request.workItemId, orgId)
			: Promise.resolve(null);
		// The question's own project lets both reads run at once; otherwise the
		// project comes from the linked Work Item.
		const [linked, known] = await Promise.all([
			readLinked,
			listAccepted(request.projectId),
		]);
		const projectId = request.projectId ?? linked?.projectId ?? null;
		const accepted = request.projectId ? known : await listAccepted(projectId);
		return renderReplyDraftBoard({ linked, projectId, accepted });
	} catch (error) {
		console.warn("reply-draft board unavailable", {
			requestId: request.id,
			exception: safeExceptionTopology(error),
		});
		return "";
	}
}

/** The drafting skill's body as the drafting tedi may read it, else null. */
async function replyDraftSkill(
	context: BaseContext,
	orgId: string,
	params: { slug: string | undefined; tediId: string },
): Promise<string | null> {
	if (!params.slug) return null;
	try {
		const entry = await getSkillEntryForMcp(context.db, orgId, {
			slug: params.slug,
			tediId: params.tediId,
		});
		return entry && entry.lifecycleState !== "archived" ? entry.content : null;
	} catch (error) {
		console.warn("reply-draft skill unavailable", {
			slug: params.slug,
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}

/** Seconds until the owner timeout, counted from the request; at least 1. */
function replyDraftFallbackDelaySeconds(
	requestedAtMs: number,
	nowMs: number,
): number {
	const elapsed = Math.max(0, nowMs - requestedAtMs) / 1000;
	return Math.max(1, Math.ceil(REPLY_DRAFT_OWNER_TIMEOUT_S - elapsed));
}

/** Dispatch key of a question's drafting attempt; attempt 1 keeps the original key. */
export function replyDraftDispatchKey(requestId: string, attempt: number) {
	return attempt <= 1
		? `reply-draft:${requestId}`
		: `reply-draft:${requestId}:${attempt}`;
}

/** D1 `CURRENT_TIMESTAMP` has no zone; it is UTC. */
function parseLedgerTime(value: string): number {
	const iso = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
	return Date.parse(iso);
}

/**
 * What a draft request does next, from the question's earlier dispatches
 * (`createdAt` of each attempt's dispatch-ledger row, null when absent) and
 * whether a draft exists. An attempt without a ledger row was never
 * dispatched, so it is (re)sent under the same key; the runtime dedupes a
 * key it already ran. A recent dispatch is in flight; an old one that left no
 * draft failed, so the next attempt starts, up to
 * {@link REPLY_DRAFT_MAX_ATTEMPTS}.
 */
export function nextReplyDraftAttempt(params: {
	hasDraft: boolean;
	dispatchedAt: ReadonlyArray<string | null>;
	nowMs: number;
}):
	| { action: "dispatch"; attempt: number }
	| { action: "pending" }
	| { action: "exhausted" } {
	if (params.hasDraft) return { action: "pending" };
	let latest = 0;
	params.dispatchedAt.forEach((at, index) => {
		if (at) latest = index + 1;
	});
	if (latest === 0) return { action: "dispatch", attempt: 1 };
	const at = parseLedgerTime(params.dispatchedAt[latest - 1] as string);
	if (Number.isFinite(at) && params.nowMs - at < REPLY_DRAFT_RETRY_AFTER_MS)
		return { action: "pending" };
	if (latest >= REPLY_DRAFT_MAX_ATTEMPTS) return { action: "exhausted" };
	return { action: "dispatch", attempt: latest + 1 };
}

/** The dispatch-ledger row of each drafting attempt, null when absent. */
async function replyDraftDispatches(context: BaseContext, requestId: string) {
	return Promise.all(
		Array.from(
			{ length: REPLY_DRAFT_MAX_ATTEMPTS },
			async (_, index) =>
				(await getChatDispatchMappingByIdempotencyKey(
					context.db,
					replyDraftDispatchKey(requestId, index + 1),
				)) ?? null,
		),
	);
}

/**
 * Tedis whose gateway credential cannot store a reply draft, so are never its
 * owner. Empty, admitting every tedi, when Descope is unconfigured or fails:
 * the drafter fallback still covers an owner that cannot propose.
 */
async function tedisDeniedReplyDraftWrite(
	context: BaseContext,
	orgId: string,
): Promise<Set<string>> {
	const { DESCOPE_PROJECT_ID, DESCOPE_MANAGEMENT_KEY, DESCOPE_BASE_URL } =
		context.env;
	if (!DESCOPE_PROJECT_ID || !DESCOPE_MANAGEMENT_KEY) return new Set();
	try {
		const { tedisDeniedUnifiedGatewayScope } =
			await import("../../lib/tedi-aih-client-sync");
		return await tedisDeniedUnifiedGatewayScope({
			env: { DESCOPE_PROJECT_ID, DESCOPE_MANAGEMENT_KEY, DESCOPE_BASE_URL },
			db: context.db,
			organizationId: orgId,
			scope: REPLY_DRAFT_WRITE_SCOPE,
		});
	} catch (error) {
		console.warn("reply-draft owner scope check unavailable", {
			orgId,
			exception: safeExceptionTopology(error),
		});
		return new Set();
	}
}

/**
 * The tedi that owns a question's subject (CTO for code and deploys, CMO for
 * go-to-market, ...), chosen from the organization's own tedis by the same
 * Clef classifier that routes lessons into tedi brains, at the lower
 * REPLY_DRAFT_ROUTE_THRESHOLD. Null when no tedi owns it, routing failed, or
 * the owner is the drafter: the configured drafter then drafts.
 */
async function owningDraftTediId(
	context: BaseContext,
	params: {
		orgId: string;
		targetUserId: string;
		drafterTediId: string;
		request: InteractionRow;
	},
): Promise<{
	tediId: string | null;
	probability: number | null;
	choiceTediId: string | null;
}> {
	try {
		const { routeCandidates, routeToOwningTedi } =
			await import("../../services/learning-feed-routing");
		const [tedis, denied] = await Promise.all([
			getTedisByOrganization(context.db, params.orgId),
			tedisDeniedReplyDraftWrite(context, params.orgId),
		]);
		const candidates = routeCandidates(
			tedis.filter(
				(tedi) =>
					tedi.status === "active" &&
					tedi.id !== params.drafterTediId &&
					!denied.has(tedi.id),
			),
			params.orgId,
			params.targetUserId,
		);
		if (candidates.length === 0)
			return { tediId: null, probability: null, choiceTediId: null };
		const metadata = params.request.metadata as Record<string, unknown>;
		const routing = await routeToOwningTedi(
			organizationModelEnv(context.env, context.db, params.orgId),
			{
				tedis: candidates,
				instructions:
					"An operator's coding agent asked them this question during a work session. Which AI worker's area of responsibility (for example engineering and deploys, marketing and go-to-market, finance) does the subject clearly belong to? Choose the worker that owns and does that work, not one that only reviews, validates or benchmarks it. Choose none unless one worker plainly owns it.",
				state: {
					subject: oneLine(params.request.subject, 300),
					agentMessage: oneLine(params.request.prompt, 2_000),
					projectId: params.request.projectId,
					...(typeof metadata.repository === "string"
						? { repository: metadata.repository }
						: {}),
				},
				surface: "reply-draft-routing",
			},
		);
		return {
			tediId: replyDraftOwnerFrom(routing),
			probability: routing.probability,
			choiceTediId: routing.choiceTediId,
		};
	} catch (error) {
		console.warn("reply-draft routing unavailable", {
			requestId: params.request.id,
			exception: safeExceptionTopology(error),
		});
		return { tediId: null, probability: null, choiceTediId: null };
	}
}

/**
 * Start a drafting turn whose event is built by `build` (every prompt read).
 * With a request lifetime to borrow, the build and the dispatch both run
 * after the response, so a caller with a short budget (the CLI hook) never
 * cancels the request before the turn is registered; the dispatch is the
 * queue consumer's own (so the idempotency ledger behaves the same) and the
 * queue is the fallback when it fails. The queue adds its batch wait and a
 * cold consumer to every draft.
 */
async function dispatchReplyDraftTurn(
	context: Pick<BaseContext, "env" | "waitUntil">,
	queue: Queue,
	build: () => Promise<AutomationEvent>,
): Promise<void> {
	const waitUntil = context.waitUntil;
	if (!waitUntil) {
		await queue.send(await build());
		return;
	}
	let event: AutomationEvent | undefined;
	const direct = async () => {
		event = await build();
		const { handleAutomationEventMessage } =
			await import("../../jobs/automation-events");
		const outcome = await handleAutomationEventMessage(context.env, event, {
			waitUntil,
		});
		if (outcome === "retry") await queue.send(event);
	};
	waitUntil(
		direct().catch(async (error) => {
			console.warn("reply-draft direct dispatch failed; queueing", {
				idempotencyKey:
					event?.kind === "tedi_turn" ? event.idempotencyKey : undefined,
				exception: safeExceptionTopology(error),
			});
			try {
				await queue.send(event ?? (await build()));
			} catch (sendError) {
				console.error("reply-draft queue fallback failed", {
					exception: safeExceptionTopology(sendError),
				});
			}
		}),
	);
}

/** The examples block for a drafting prompt; a read failure drafts without it. */
async function replyDraftExamples(
	context: BaseContext,
	policy: AgentTurnTriagePolicy,
	params: { orgId: string; targetUserId: string; request: InteractionRow },
): Promise<string> {
	const { examples } = policy.drafting;
	if (!examples.enabled) return "";
	try {
		return await buildReplyDraftExamplesBlock(context.db, {
			...params,
			count: examples.count,
		});
	} catch (error) {
		console.warn("reply-draft examples unavailable", {
			requestId: params.request.id,
			exception: safeExceptionTopology(error),
		});
		return "";
	}
}

async function requireInteraction(
	context: BaseContext,
	orgId: string,
	requestId: string,
): Promise<InteractionRow> {
	const request = await getWorkInteraction(context.db, {
		orgId,
		interactionId: requestId,
	});
	if (!request)
		throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
	return request;
}

/**
 * Delivery of a proposed draft. `auto` only when every guardrail holds:
 * policy `autoSend.enabled`, the drafter asserted `reversible`, the question
 * is quiet (checked by the caller and the DB insert guard), it carries a
 * `metadata.sessionId`, fewer than `autoSend.maxConsecutive` of that
 * session's earlier questions were auto-answered since the user last replied
 * there, and every Clef `deliveryGate` check passes over the question's
 * prompt and the draft body. Anything else, including a gate model failure,
 * is `review`. `gate` is the gate audit, null when the gate was not reached.
 */
export async function decideReplyDraftDelivery(
	context: Pick<BaseContext, "db" | "env">,
	params: {
		policy: AgentTurnTriagePolicy;
		defaults: AgentTurnDefaults;
		reversible: boolean;
		body: string;
		request: InteractionRow;
		targetUserId: string;
		/** Set for a steering draft: its `gateSkips` checks are not asked. */
		steering?: AgentTurnSteeringPolicy | null;
	},
): Promise<{
	delivery: AgentReplyDraftDelivery;
	gate: AgentReplyDeliveryGateResult | null;
}> {
	const review = { delivery: "review", gate: null } as const;
	const { autoSend } = params.policy;
	if (!autoSend.enabled || params.reversible !== true) return review;
	if (autoSend.maxConsecutive <= 0) return review;
	const metadata = params.request.metadata as Record<string, unknown>;
	if (metadata.decisionDeck || params.policy.classPolicies) {
		const events = await listLearningInteractions(context.db, {
			organizationId: params.request.orgId,
			personalScopeId: params.targetUserId,
			scopeKind: "personal",
			scopeId: params.targetUserId,
			surfaces: ["decision_capture"],
			limit: 200,
		});
		if (
			learnedClassDelivery({
				metadata,
				policies: params.policy.classPolicies ?? {},
				events,
				userId: params.targetUserId,
				sample: crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
			}) !== "auto"
		)
			return review;
	}
	const sessionId = metadata.sessionId;
	if (typeof sessionId !== "string" || sessionId.length === 0) return review;
	let learningReceipt: AgentReplyDeliveryGateResult["learningReceipt"];
	try {
		const learned = await readDecisionLearning(
			context.db,
			params.request.orgId,
			params.targetUserId,
		);
		if (learned.config.enabled) {
			const decision = DecisionEnvelopeSchema.safeParse(metadata.decisionDeck);
			const classId = decision.success
				? decision.data.classId
				: typeof metadata.decisionClass === "string"
					? metadata.decisionClass
					: params.request.kind;
			const readiness = learningAutoReadiness(
				{ id: params.request.id, classId, protected: !params.reversible },
				learned,
			);
			const approval = decideAutoApproval({
				kind: "learned_class",
				classId,
				autoApproveClasses: learned.config.autoApproveClasses,
				ready: readiness.ready,
			});
			if (!approval.autoApprove) return review;
			learningReceipt = {
				approvalReason: approval.reason,
				classId,
				unchanged: readiness.unchanged,
				threshold: learned.config.unchangedThreshold,
				sampled: readiness.sampled,
				evidenceIds: readiness.evidenceIds,
			};
		}
	} catch {
		return review;
	}
	const consecutive = await countConsecutiveAutoReplies(context.db, {
		orgId: params.request.orgId,
		interactionId: params.request.id,
		targetUserId: params.targetUserId,
		sessionId,
		createdAt: params.request.createdAt,
		limit: autoSend.maxConsecutive,
	});
	if (consecutive >= autoSend.maxConsecutive) return review;
	const fullGate =
		params.policy.deliveryGate ?? params.defaults.policy.deliveryGate;
	if (!fullGate) return review;
	const skips = params.steering?.gateSkips ?? [];
	const questions = fullGate.questions.filter(
		(question) => !skips.includes(question.id),
	);
	const gate = await evaluateReplyDraftGate(
		organizationModelEnv(context.env, context.db, params.request.orgId),
		{
			gate: questions.length > 0 ? { ...fullGate, questions } : fullGate,
			agentMessage: params.request.prompt,
			draftReply: params.body,
		},
	);
	return {
		delivery: gate.status === "pass" ? "auto" : "review",
		gate: learningReceipt ? { ...gate, learningReceipt } : gate,
	};
}

export const requestReplyDraft = draftWriteOs.requestReplyDraft.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const request = await requireInteraction(context, orgId, input.requestId);
		if (
			actor.type !== "user" ||
			request.targetType !== "user" ||
			request.targetId !== actor.id
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the question's target user may request a reply draft",
			);
		}
		const observedAt = new Date().toISOString();
		const questionReason = replyDraftQuestionIneligibility(request, observedAt);
		if (questionReason) return { status: "ineligible", reason: questionReason };
		const { policy, defaults } = await readPolicyStateFor(
			context,
			actor.id,
			orgId,
		);
		const steer = await steeringVerdict(context, policy, request, defaults);
		// A turn that asks nothing and is on track is acknowledged, not drafted:
		// a drafted "carry on" would wake the session for another empty turn.
		if (
			policy.fyi.autoAcknowledge &&
			steer === "none" &&
			isFyiTurn(policy, request.metadata, defaults)
		) {
			if (await acknowledgeFyiQuestion(context, actor, request, observedAt))
				return { status: "acknowledged" };
			return { status: "ineligible", reason: "not_open" };
		}
		if (!policy.drafting.enabled)
			return { status: "ineligible", reason: "drafting_disabled" };
		const drafter = await activeDraftingTedi(context, policy, orgId);
		if (!drafter) return { status: "ineligible", reason: "no_drafting_tedi" };
		const tediId = drafter.id;
		if (steer === "escalate")
			return { status: "ineligible", reason: "steering_repeated" };

		const queue = context.env.AUTOMATION_EVENTS;
		if (!queue) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Automation queue binding is not configured",
			);
		}
		// Only the attempt state is read before answering; the prompt's reads
		// run after the response (see dispatchReplyDraftTurn).
		const [latestDraft, dispatches] = await Promise.all([
			getLatestReplyDraft(context.db, { orgId, interactionId: request.id }),
			replyDraftDispatches(context, request.id),
		]);
		const next = nextReplyDraftAttempt({
			hasDraft: latestDraft !== null,
			dispatchedAt: dispatches.map((row) => row?.createdAt ?? null),
			nowMs: Date.parse(observedAt),
		});
		if (next.action === "pending") return { status: "queued" };
		if (next.action === "exhausted")
			return { status: "ineligible", reason: "attempts_exhausted" };
		const key = replyDraftDispatchKey(request.id, next.attempt);
		// The first attempt goes to the tedi that owns the question's subject;
		// a re-request, or no clear owner, goes to the configured drafter.
		const build = async (): Promise<AutomationEvent> => {
			const [
				owner,
				ownerTurnModel,
				sessions,
				examples,
				board,
				skill,
				preferences,
			] = await Promise.all([
				next.attempt === 1
					? owningDraftTediId(context, {
							orgId,
							targetUserId: actor.id,
							drafterTediId: tediId,
							request,
						})
					: Promise.resolve({
							tediId: null,
							probability: null,
							choiceTediId: null,
						}),
				next.attempt === 1
					? drafterTurnModel(context, drafter)
					: Promise.resolve(null),
				listWorkAgentSessions(context.db, {
					organizationId: orgId,
					userId: actor.id,
					includeEnded: false,
					now: observedAt,
				}),
				replyDraftExamples(context, policy, {
					orgId,
					targetUserId: actor.id,
					request,
				}),
				replyDraftBoard(context, orgId, request),
				replyDraftSkill(context, orgId, {
					slug: policy.drafting.skillSlug,
					tediId,
				}),
				readDraftPreferences(context.db, orgId, actor.id),
			]);
			const source = `${REPLY_DRAFT_SOURCE}:v${defaults.replyDraft.promptVersion}`;
			console.log("reply-draft route", {
				requestId: request.id,
				attempt: next.attempt,
				tediId: owner.tediId ?? tediId,
				routed: owner.tediId !== null,
				probability: owner.probability,
				// The classifier's pick before the threshold: a tedi id, or none.
				choice: owner.choiceTediId ?? "none",
			});
			// The owner keeps its memory, persona and tools but drafts on the
			// drafter's fast model for this one turn.
			const turnModel = owner.tediId ? ownerTurnModel : null;
			const event = AutomationEventSchema.parse({
				kind: "tedi_turn",
				organizationId: orgId,
				tediId: owner.tediId ?? tediId,
				...(turnModel ? { turnModel } : {}),
				content: renderReplyDraftPrompt(defaults, {
					request,
					sessions,
					skillSlug: policy.drafting.skillSlug,
					skillContent: skill,
					board,
					turnTypeChoices: policy.turnTypeChoices,
					examples: [examples, preferences].filter(Boolean).join("\n"),
					attention: askedAttention(request.metadata, defaults),
					steer: steer === "steer" ? steeringOf(policy, defaults)?.draft : null,
				}),
				// One drafting turn per attempt: the dispatch ledger makes
				// redelivery and repeat requests of the same attempt no-ops.
				idempotencyKey: key,
				// A fresh conversation per attempt: a draft never queues behind, or
				// inherits the state of, the tedi's main conversation or a failed
				// earlier attempt.
				conversationId: key,
				source: owner.tediId ? `${source}:owner` : source,
			});
			if (owner.tediId && event.kind === "tedi_turn") {
				// The owner's draft is not guaranteed in time: the drafter takes the
				// next attempt unless a draft has landed by then. The timer counts
				// from the request, not from the end of this build.
				const fallbackKey = replyDraftDispatchKey(request.id, 2);
				await queue.send(
					{
						...event,
						tediId,
						turnModel: undefined,
						idempotencyKey: fallbackKey,
						conversationId: fallbackKey,
						source: `${source}:owner-timeout`,
						skipIfReplyDraftFor: request.id,
					},
					{
						delaySeconds: replyDraftFallbackDelaySeconds(
							Date.parse(observedAt),
							Date.now(),
						),
					},
				);
			}
			return event;
		};
		await dispatchReplyDraftTurn(context, queue, build);
		return { status: "queued" };
	},
);

export const proposeReplyDraft = draftWriteOs.proposeReplyDraft.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "tedi") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the configured drafting tedi may propose a reply draft",
			);
		}
		const request = await requireInteraction(context, orgId, input.requestId);
		const targetUserId =
			request.targetType === "user" ? request.targetId : null;
		const [{ policy, defaults }, dispatches, existing] = await Promise.all([
			readPolicyStateFor(context, targetUserId, orgId),
			replyDraftDispatches(context, request.id),
			getLatestReplyDraft(context.db, { orgId, interactionId: request.id }),
		]);
		// The configured drafter, or the tedi this question's drafting turn was
		// dispatched to (its owner, chosen at request time).
		const dispatchedToActor = dispatches.some(
			(row) => row?.tediId === actor.id && row.organizationId === orgId,
		);
		if (
			!targetUserId ||
			!policy.drafting.enabled ||
			(policy.drafting.tediId !== actor.id && !dispatchedToActor)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the configured drafting tedi may propose a reply draft",
			);
		}
		const now = new Date().toISOString();
		const reason = replyDraftQuestionIneligibility(request, now);
		if (reason) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				`Question cannot be drafted: ${reason}`,
			);
		}
		// The owner and the timeout fallback may both finish: the first wins.
		if (existing) {
			throw createError(
				ErrorCodes.CONFLICT,
				"This question already has a reply draft",
			);
		}
		// An off-track turn's draft is a steering reply, whatever label it chose.
		const steering = steeringOf(policy, defaults);
		const steered = isOffTrack(steering, request.metadata);
		const { delivery, gate } = await decideReplyDraftDelivery(context, {
			policy,
			defaults,
			reversible: input.reversible,
			body: input.body,
			request,
			targetUserId,
			steering: steered ? steering : null,
		});
		try {
			const draft = await insertReplyDraft(context.db, {
				id: crypto.randomUUID(),
				orgId,
				interactionId: request.id,
				drafterId: actor.id,
				body: input.body,
				rationale: input.rationale,
				turnType: steered
					? AGENT_REPLY_STEER_TURN_TYPE
					: (input.turnType ?? null),
				delivery,
				gate: gate as Record<string, JsonValue> | null,
				now,
			});
			return { draftId: draft.id, delivery: draft.delivery };
		} catch (error) {
			rethrowWorkControlError(error, { invalidPrincipal: "forbidden" });
		}
	},
);

export const getReplyDraftAcceptanceProcedure =
	readOs.getReplyDraftAcceptance.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Reply-draft acceptance belongs to a Tedix user identity",
			);
		}
		const { policy } = await readPolicyStateFor(context, actor.id, orgId);
		const byTurnType = await getReplyDraftAcceptance(
			context.db,
			{ orgId, targetUserId: actor.id, since: input.since },
			policy.eligibility,
		);
		return { byTurnType, policy: policy.eligibility };
	});

/** The caller's drafting tedis, ranked by replies that stood. */
export const getReplyDraftLeaderboardProcedure =
	readOs.getReplyDraftLeaderboard.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Reply-draft leaderboard belongs to a Tedix user identity",
			);
		}
		const tedis = await getReplyDraftLeaderboard(context.db, {
			orgId,
			targetUserId: actor.id,
			since: input.since,
			todaySince: input.todaySince,
		});
		const levels = await readReplyDraftLevels(
			context.db,
			orgId,
			tedis.map((row) => row.tediId),
		);
		return {
			tedis: tedis.map((row) => ({
				...row,
				level: levels.get(row.tediId) ?? null,
			})),
		};
	});
