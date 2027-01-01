import type { RequestCover } from "@tedix/api-contract/schemas/work-interaction-queries";
import {
	coverForRequest,
	getAwayPeriod,
	listCoveredPeriods,
} from "@tedix/db/queries/work-items/away-cover";
import type { DeckSourceWorkFacts } from "@tedix/api-contract/schemas/deck-priority";
import type { ServedObjective } from "@tedix/api-contract/schemas/organization-purpose";
import {
	type ListWorkInteractionInboxInputSchema,
	WorkInteractionInboxRowSchema,
} from "@tedix/api-contract/schemas/work-interaction-queries";
import { deckInteractionKind } from "@tedix/api-contract/utils/deck-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { prefetchDecisionSources } from "@tedix/db/queries/work-items/decision-source-prefetch";
import { ownerLeadAgentId } from "@tedix/db/queries/work-items/approval-actors";
import { decisionSourcesReview } from "@tedix/db/queries/work-items/decision-sources";
import {
	listDeckSourceObjectives,
	listDeckSourceObjectivesAndWorkFacts,
} from "@tedix/db/queries/work-items/deck-sweep";
import { listWorkBlockedByInteractions } from "@tedix/db/queries/work-items/human-wait";
import {
	listWorkInteractionInbox,
	listWorkInteractionInboxEnrichment,
} from "@tedix/db/queries/work-items/interaction-inbox";
import { listWorkItemTitlesByShortIds } from "@tedix/db/queries/work-items/work-item-short-ids";
import type * as z from "zod";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { requireOrgId } from "../org-scope";
import type { BaseContext } from "../orpc";
import { connectionAccessPrompts } from "./work-interaction-connection-copy";
import {
	askedBy,
	creatorHarness,
	quotedShortIds,
} from "./work-interactions-inbox-formatting";
import {
	requestOutput,
	rowAttention,
	listedRequest,
	rowResolution,
	storedGate,
	validInboxRow,
} from "./work-interactions-shared";
import type { VerifiedActiveWorkActor } from "./work-items-principal";

export { projectCliInboxRow } from "./work-interactions-inbox-formatting";

async function activeCovers(
	context: BaseContext,
	orgId: string,
	userId: string,
	now: string,
) {
	const [covered, period] = await Promise.all([
		listCoveredPeriods(context.db, orgId, userId, now),
		getAwayPeriod(context.db, orgId, userId, now),
	]);
	// A cover who may not answer is shown none of the away person's requests.
	return {
		covered: covered.filter((item) => item.cover.canAnswer),
		mine: period && period.from <= now ? period : null,
	};
}

/** Internal projection for an already authorized inbox subject. It grants no actor authority. */
export async function readInteractionInbox(
	context: BaseContext,
	input: z.infer<typeof ListWorkInteractionInboxInputSchema>,
	recipient: { type: VerifiedActiveWorkActor["type"]; id: string },
	observedAt: string,
	interactionIds?: string[],
	includeLead = false,
	includeCover = includeLead,
) {
	const orgId = requireOrgId(context);
	const lead =
		includeLead && recipient.type === "user"
			? await ownerLeadAgentId(
					context.db,
					orgId,
					recipient.id,
					context.delegatedApprovals?.organizationId === orgId
						? context.delegatedApprovals.policy
						: undefined,
				)
			: null;
	// The person's own view also shows who they cover and who covers them.
	const { covered, mine } =
		includeCover && recipient.type === "user"
			? await activeCovers(context, orgId, recipient.id, observedAt)
			: { covered: [], mine: null };
	const page = await listWorkInteractionInbox(context.db, {
		orgId,
		covering: covered.map((period) => period.away.userId),
		interactionIds,
		subjectSearch: input.subjectSearch,
		states: input.states,
		kinds: input.kinds,
		decisionKind: input.decisionKind,
		urgency: input.urgency,
		workItemId: input.workItemId,
		projectId: input.projectId,
		targetType: recipient.type,
		targetId: recipient.id,
		alsoTarget: lead ? { type: "external_agent", id: lead } : undefined,
		routedForOwner: lead ? recipient.id : undefined,
		cursor: input.cursor,
		limit: input.limit,
		observedAt,
	});
	// Keep the database cursor even when every card in this page is withheld.
	const rows = page.data.filter(({ request }) => {
		if (isRecord(request.metadata)) return true;
		console.warn("Skipped invalid Work interaction inbox row", {
			interactionId: request.id,
			issues: [{ path: "request.metadata", code: "invalid_type" }],
		});
		return false;
	});
	const prefetch = await prefetchDecisionSources(
		context.db,
		orgId,
		rows.map((row) => row.request),
	);
	const current = await Promise.all(
		rows.map((row) =>
			decisionSourcesReview(context.db, orgId, row.request, {
				prefetch,
			}).then((review) => review.current || Boolean(review.reviewable)),
		),
	);
	page.data = rows.filter((_, index) => current[index]);
	const baseShortIds = page.data.flatMap((row) => quotedShortIds(row.request));
	const enrichment = await listWorkInteractionInboxEnrichment(context.db, {
		orgId,
		personId: recipient.type === "user" ? recipient.id : null,
		requests: page.data.map((row) => row.request),
		shortIds: baseShortIds,
	});
	const outbound = new Map(
		enrichment.outboundRows.map((overlay) => [overlay.interactionId, overlay]),
	);
	const copy = new Map(
		enrichment.presentations.map((row) => [
			row.interactionId,
			row.presentation,
		]),
	);
	const prompts = await connectionAccessPrompts(
		context,
		page.data.map((row) => row.request),
	);
	const requests = page.data.map((row) => {
		const overlay = outbound.get(row.request.id);
		const request = {
			...row.request,
			prompt: prompts.get(row.request.id) ?? row.request.prompt,
		};
		return requestOutput(
			overlay
				? {
						...request,
						subject: overlay.subject,
						expiresAt:
							overlay.record.outbound.stageExpiresAt ?? row.request.expiresAt,
						metadata: {
							...row.request.metadata,
							schema: "tedix.outbound.v1",
							outboundWorkItemId: overlay.workItemId,
							outboundStatus: overlay.status,
						},
					}
				: request,
			rowAttention(row),
			rowResolution(row),
			copy.get(row.request.id),
		);
	});
	const baseShortIdSet = new Set(baseShortIds);
	const extraShortIds = requests
		.flatMap(quotedShortIds)
		.filter((id) => !baseShortIdSet.has(id));
	const cardWork = new Map(
		requests.map((request) => [
			request.id,
			request.workItemId ?? enrichment.sourceWork.get(request.id),
		]),
	);
	const workIds = [
		...new Set(
			[...cardWork.values()].filter((id): id is string => Boolean(id)),
		),
	];
	const openQuestionIds = new Set(
		requests.flatMap((request, index) =>
			recipient.type === "user" &&
			page.data[index]?.effectiveState === "open" &&
			deckInteractionKind(request.kind, request.metadata) === "question"
				? [request.id]
				: [],
		),
	);
	const [blockedWork, extraReferences, workEnrichment] = await Promise.all([
		listWorkBlockedByInteractions(
			context.db,
			orgId,
			[...openQuestionIds],
			observedAt,
		),
		extraShortIds.length
			? listWorkItemTitlesByShortIds(context.db, {
					orgId,
					shortIds: extraShortIds,
				})
			: Promise.resolve([]),
		// Ranking facts only order the inbox; a failed read never hides it.
		listDeckSourceObjectivesAndWorkFacts(context.db, orgId, workIds).catch(
			async (error: unknown) => {
				console.warn("inbox ranking facts unavailable", {
					exception: safeExceptionTopology(error),
				});
				const facts = new Map<string, DeckSourceWorkFacts>();
				try {
					return {
						objectives: await listDeckSourceObjectives(
							context.db,
							orgId,
							workIds,
						),
						facts,
					};
				} catch (fallbackError) {
					console.warn("inbox ranking objectives unavailable", {
						exception: safeExceptionTopology(fallbackError),
					});
					return {
						objectives: new Map<string, ServedObjective>(),
						facts,
					};
				}
			},
		),
	]);
	const references = extraReferences.length
		? [...enrichment.references, ...extraReferences]
		: enrichment.references;
	const objectives = new Map<
		string,
		ReturnType<typeof workEnrichment.objectives.get>
	>();
	const sourceWork = new Map<string, DeckSourceWorkFacts>();
	for (const [cardId, workId] of cardWork) {
		if (!workId) continue;
		const objective = workEnrichment.objectives.get(workId);
		if (objective) objectives.set(cardId, objective);
		const fact = workEnrichment.facts.get(workId);
		if (fact) sourceWork.set(cardId, fact);
	}
	const lastDecisions = new Map(
		enrichment.decisions.map((row) => [row.interactionId, row.decision]),
	);
	const tediNames = new Map(
		enrichment.tedis.map((tedi) => [tedi.id, tedi.displayName ?? tedi.name]),
	);
	const sessionHarnesses = new Map(
		enrichment.sessions.map((session) => [session.id, session]),
	);
	const draftsByInteraction = new Map(
		enrichment.drafts.map((draft) => [draft.interactionId, draft]),
	);
	const covers = new Map<string, RequestCover>();
	await Promise.all(
		page.data.map(async ({ request }) => {
			if (request.targetType !== "user") return;
			const period =
				request.targetId === recipient.id
					? mine
					: covered.find(({ away }) => away.userId === request.targetId);
			if (period)
				covers.set(
					request.id,
					await coverForRequest(
						context.db,
						orgId,
						request,
						period,
						recipient.id,
					),
				);
		}),
	);
	return {
		data: page.data.flatMap((row, index) => {
			const request = requests[index] as (typeof requests)[number];
			const quoted = new Set(quotedShortIds(request));
			const lastRelatedDecision = lastDecisions.get(request.id);
			const cover = covers.get(request.id);
			const covering = cover?.covering === true;
			const draft = covering ? undefined : draftsByInteraction.get(request.id);
			const projected = {
				request: listedRequest(request),
				effectiveState: row.effectiveState,
				canRespond:
					row.effectiveState === "open" && !(covering && cover?.stays),
				canCancel: false,
				...(cover && row.effectiveState === "open" ? { cover } : {}),
				outbound: outbound.get(request.id)?.record,
				latestDraft: draft
					? {
							id: draft.id,
							body: draft.body,
							rationale: draft.rationale,
							drafterId: draft.drafterId,
							drafterName: tediNames.get(draft.drafterId) ?? null,
							createdAt: draft.createdAt,
							turnType: draft.turnType,
							delivery: draft.delivery,
							gate: storedGate(draft.gate),
						}
					: null,
				workItem: row.workItem?.id ? row.workItem : null,
				...(openQuestionIds.has(request.id)
					? {
							blockedWorkItems: [
								...(blockedWork.get(request.id)?.values() ?? []),
							],
						}
					: {}),
				lastRelatedDecision: lastRelatedDecision ?? null,
				responseCount: row.responseCount,
				askedBy:
					askedBy(request, recipient.id, tediNames, sessionHarnesses) +
					(lead && request.requestedFromType === "external_agent"
						? " · Routed to your lead agent"
						: ""),
				creatorHarness: creatorHarness(request, sessionHarnesses),
				references: references.filter((ref) => quoted.has(ref.shortId)),
				...(objectives.has(request.id)
					? { objective: objectives.get(request.id) }
					: {}),
				...(sourceWork.has(request.id)
					? { sourceWork: sourceWork.get(request.id) }
					: {}),
			};
			return validInboxRow(
				WorkInteractionInboxRowSchema,
				projected,
				request.id,
			);
		}),
		nextCursor: page.nextCursor,
		hasMore: page.hasMore,
		observedAt,
	};
}
