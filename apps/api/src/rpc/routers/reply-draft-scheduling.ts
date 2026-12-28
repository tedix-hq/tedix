import type { AutomationEvent } from "@tedix/api-contract/schemas/automation-events";
import { getChatDispatchMappingByIdempotencyKey } from "@tedix/db/queries/chat-dispatch";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import { oneLine } from "@tedix/worker-kit/text";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { organizationModelEnv } from "../../services/unrouted-model-egress";
import type { BaseContext } from "../orpc";
import type { InteractionRow } from "./agent-turn-attention";
import { replyDraftOwnerFrom } from "./reply-draft-eligibility";

/** The scope a tedi needs to store a reply draft (`proposeReplyDraft`). */
export const REPLY_DRAFT_WRITE_SCOPE = "mcp:messaging.write";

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

/** Seconds until the owner timeout, counted from the request; at least 1. */
export function replyDraftFallbackDelaySeconds(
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
export function parseLedgerTime(value: string): number {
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
export async function replyDraftDispatches(
	context: BaseContext,
	requestId: string,
) {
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
export async function tedisDeniedReplyDraftWrite(
	context: BaseContext,
	orgId: string,
): Promise<Set<string>> {
	const { DESCOPE_PROJECT_ID, DESCOPE_MANAGEMENT_KEY, DESCOPE_BASE_URL } =
		context.env;
	if (!DESCOPE_PROJECT_ID || !DESCOPE_MANAGEMENT_KEY) return new Set();
	try {
		const { tedisDeniedUnifiedGatewayScope } =
			await import("../../lib/tedi-aih-denied-scopes");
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
export async function owningDraftTediId(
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
export async function dispatchReplyDraftTurn(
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
			await import("../../jobs/automation-event-dispatch");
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
