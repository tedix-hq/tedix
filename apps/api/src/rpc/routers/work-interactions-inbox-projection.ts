import type { DeckSourceWorkFacts } from "@tedix/api-contract/schemas/deck-priority";
import type { ServedObjective } from "@tedix/api-contract/schemas/organization-purpose";
import { PersonalAgentContributionSchema } from "@tedix/api-contract/schemas/personal-agent-inbound";
import {
	ListWorkInteractionCliInboxResultSchema,
	type ListWorkInteractionInboxInputSchema,
	WorkInteractionInboxRowSchema,
} from "@tedix/api-contract/schemas/work-interaction-queries";
import { WORK_PROPOSAL_SCHEMA } from "@tedix/api-contract/schemas/work-proposals";
import { deckInteractionKind } from "@tedix/api-contract/utils/deck-routing";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import { CAPTURE_HEALTH_SCHEMA } from "@tedix/db/queries/work-items/capture-health";
import { prefetchDecisionSources } from "@tedix/db/queries/work-items/decision-source-prefetch";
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
import {
	requestOutput,
	rowAttention,
	rowResolution,
	storedGate,
	validInboxRow,
} from "./work-interactions-shared";
import type { VerifiedActiveWorkActor } from "./work-items-principal";

type RequestOutput = ReturnType<typeof requestOutput>;

/** 8-character Work Item short ids quoted in the lines a person reads. */
function quotedShortIds(
	request: Pick<RequestOutput, "subject" | "metadata">,
): string[] {
	const metadata = request.metadata as Record<string, unknown>;
	const text = [request.subject, metadata.neededFromYou, metadata.reason]
		.filter((value): value is string => typeof value === "string")
		.join(" ");
	return [...text.matchAll(/\b[0-9a-f]{8}\b/gi)].map((match) =>
		match[0].toLowerCase(),
	);
}

const AGENT_HOSTS: Record<string, string> = {
	"claude-code": "Claude Code session",
	codex: "Codex session",
	cursor: "Cursor session",
	antigravity: "Antigravity session",
	opencode: "OpenCode session",
	devin: "Devin session",
	t3: "T3 session",
	cli: "Tedix CLI",
};

function creatorHarness(
	request: RequestOutput,
	sessionHarnesses: ReadonlyMap<
		string,
		{ principalId: string; harness: string }
	>,
): string | null {
	if (request.creatorType === "tedi") return null;
	const metadata = request.metadata as Record<string, unknown>;
	const session =
		typeof metadata.agentSession === "string"
			? metadata.agentSession
			: request.creatorSessionId;
	const storedSession = sessionHarnesses.get(request.creatorSessionId ?? "");
	const verifiedHost =
		request.creatorType === "external_agent" &&
		storedSession?.principalId === request.creatorId
			? storedSession.harness
			: undefined;
	const host =
		verifiedHost ??
		(typeof metadata.host === "string"
			? metadata.host
			: session
				? typeof metadata.agentHarness === "string"
					? metadata.agentHarness
					: session.split(":")[0]
				: null);
	return host && !/^[0-9a-f-]{36}$/i.test(host) ? host : null;
}

/** Who asked, in plain words, for the person deciding what to do with it. */
function askedBy(
	request: RequestOutput,
	callerId: string,
	tediNames: ReadonlyMap<string, string>,
	sessionHarnesses: ReadonlyMap<
		string,
		{ principalId: string; harness: string }
	>,
): string {
	const metadata = request.metadata as Record<string, unknown>;
	if (metadata.schema === WORK_PROPOSAL_SCHEMA)
		return metadata.source === "tedix learn" ? "Onboarding" : "Tedix";
	if (metadata.schema === CAPTURE_HEALTH_SCHEMA) return "Tedix";
	if (request.creatorType === "system") {
		const personal = PersonalAgentContributionSchema.safeParse(
			metadata.personalAgentContribution,
		);
		return personal.success
			? `${personal.data.sourceAgentName} · your personal agent`
			: "Tedix";
	}
	if (request.creatorType === "tedi")
		return tediNames.get(request.creatorId) ?? "A tedi";
	const runner = laneRunnerAsker(metadata);
	if (runner) return runner;
	const host = creatorHarness(request, sessionHarnesses);
	if (host && Object.hasOwn(AGENT_HOSTS, host)) return AGENT_HOSTS[host]!;
	if (host || request.creatorType === "external_agent")
		return "Your coding assistant";
	return request.creatorId === callerId ? "You" : "A teammate";
}

/** Internal projection for an already authorized inbox subject. It grants no actor authority. */
export async function readInteractionInbox(
	context: BaseContext,
	input: z.infer<typeof ListWorkInteractionInboxInputSchema>,
	recipient: { type: VerifiedActiveWorkActor["type"]; id: string },
	observedAt: string,
	interactionIds?: string[],
) {
	const orgId = requireOrgId(context);
	const page = await listWorkInteractionInbox(context.db, {
		orgId,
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
	const requests = page.data.map((row) => {
		const overlay = outbound.get(row.request.id);
		return requestOutput(
			overlay
				? {
						...row.request,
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
				: row.request,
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
	return {
		data: page.data.flatMap((row, index) => {
			const request = requests[index] as (typeof requests)[number];
			const quoted = new Set(quotedShortIds(request));
			const lastRelatedDecision = lastDecisions.get(request.id);
			const draft = draftsByInteraction.get(request.id);
			const projected = {
				request,
				effectiveState: row.effectiveState,
				canRespond: row.effectiveState === "open",
				canCancel: false,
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
				askedBy: askedBy(request, recipient.id, tediNames, sessionHarnesses),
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

export function projectCliInboxRow(
	row: Awaited<ReturnType<typeof listWorkInteractionInbox>>["data"][number],
) {
	const { metadata: _metadata, ...request } = requestOutput({
		...row.request,
		metadata: isRecord(row.request.metadata) ? row.request.metadata : {},
	});
	const projected = {
		request: {
			...request,
			prompt: request.prompt.slice(0, 800),
			promptComplete: request.prompt.length <= 800,
		},
		effectiveState: row.effectiveState,
		canRespond: row.effectiveState === "open",
		canCancel: false,
		workItem: row.workItem?.id ? row.workItem : null,
		responseCount: row.responseCount,
	};
	return validInboxRow(
		ListWorkInteractionCliInboxResultSchema.shape.data.element,
		projected,
		request.id,
	);
}
