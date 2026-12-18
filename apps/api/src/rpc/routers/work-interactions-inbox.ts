import { ownerLeadAgentId } from "@tedix/db/queries/work-items/delegated-approvals";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import { PersonalAgentContributionSchema } from "@tedix/api-contract/schemas/personal-agent-inbound";
import {
	ListWorkInteractionCliInboxResultSchema,
	type ListWorkInteractionInboxInputSchema,
	WORK_PROPOSAL_SCHEMA,
	WorkInteractionInboxRowSchema,
} from "@tedix/api-contract/schemas/work-interactions";
import { deckInteractionKind } from "@tedix/api-contract/utils/deck-projection";
import { listWorkBlockedByInteractions } from "@tedix/db/queries/work-items/human-wait";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type * as z from "zod";
import type { DeckSourceWorkFacts } from "@tedix/api-contract/schemas/deck-priority";
import {
	decisionSourcesReview,
	prefetchDecisionSources,
} from "@tedix/db/queries/work-items/decision-sources";
import { recheckDecisionAction } from "../../services/decision-action-recheck";
import {
	listDeckSourceObjectives,
	listDeckSourceObjectivesAndWorkFacts,
} from "@tedix/db/queries/work-items/deck-sweep";
import { listWorkItemTitlesByShortIds } from "@tedix/db/queries/work-items/work-item-reads";
import {
	getWorkInteraction,
	getWorkInteractions,
} from "@tedix/db/queries/work-items/interactions";
import {
	listWorkInteractionInbox,
	listWorkInteractionInboxEnrichment,
} from "@tedix/db/queries/work-items/interaction-inbox";
import {
	listUndeliveredWorkInteractionResponses,
	recordWorkInteractionDeliveries,
} from "@tedix/db/queries/work-items/interaction-deliveries";
import { CAPTURE_HEALTH_SCHEMA } from "@tedix/db/queries/work-items/capture-health";
import { recordAutoReplyDelivery } from "@tedix/db/queries/work-items/reply-draft-writes";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscriptions";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	type VerifiedActiveWorkActor,
	verifiedActiveWorkActor,
} from "./work-items-principal";
import { requireOwnerAdminWorkReader } from "./work-items/access-guards";
import { hasAuthoritativeExternalWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import {
	readOs,
	writeOs,
	rethrowInteractionError,
	requestOutput,
	rowAttention,
	rowResolution,
	responseOutput,
	storedGate,
} from "./work-interactions-shared";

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

function validInboxRow<T>(
	schema: z.ZodType<T>,
	row: unknown,
	interactionId: string,
): T[] {
	const parsed = schema.safeParse(row);
	if (parsed.success) return [parsed.data];
	console.warn("Skipped invalid Work interaction inbox row", {
		interactionId,
		issues: parsed.error.issues.slice(0, 10).map(({ path, code }) => ({
			path: path.map(String).join("."),
			code,
		})),
	});
	return [];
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
					error: error instanceof Error ? error.name : "unknown",
				});
				return {
					objectives: await listDeckSourceObjectives(
						context.db,
						orgId,
						workIds,
					),
					facts: new Map<string, DeckSourceWorkFacts>(),
				};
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

export const listInboxProcedure = readOs.listInbox.handler(
	async ({ input, context }) => {
		const caller = await verifiedActiveWorkActor(
			context,
			requireOrgId(context),
		);
		return readInteractionInbox(
			context,
			input,
			caller,
			new Date().toISOString(),
		);
	},
);

export const listCliInboxProjectionProcedure =
	readOs.listCliInboxProjection.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
		// The owner may answer what routing sent to their lead agent, so their
		// CLI list shows it. The OS deck keeps it off their Needs-you list.
		const lead =
			caller.type === "user"
				? await ownerLeadAgentId(context.db, orgId, caller.id)
				: null;
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			subjectSearch: input.subjectSearch,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			targetType: caller.type,
			targetId: caller.id,
			alsoTarget: lead ? { type: "external_agent", id: lead } : undefined,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		const rowSchema =
			ListWorkInteractionCliInboxResultSchema.shape.data.element;
		return {
			data: page.data.flatMap((row) => {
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
				return validInboxRow(rowSchema, projected, request.id);
			}),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	});

const auditText = WorkInteractionInboxRowSchema.shape.request.shape;

function fitAuditText(value: string, limit: number | null): string {
	const text = value.trim();
	if (limit === null || text.length <= limit) return text;
	const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "");
	return `${prefix.trimEnd()}…`;
}

/** Keep the page readable when a stored ledger row cannot be projected. */
function ledgerRows(
	rows: Awaited<ReturnType<typeof listWorkInteractionInbox>>["data"],
	canCancel: (row: { effectiveState: string }) => boolean,
	audit?: { executorId: string | undefined },
) {
	const executorId = audit?.executorId;
	return rows.flatMap((row) => {
		// Historical requests could omit the recipient. There is no principal to display.
		if (audit && (!row.request.targetType || !row.request.targetId)) return [];
		let request: ReturnType<typeof requestOutput>;
		try {
			request = requestOutput(
				row.request,
				rowAttention(row),
				rowResolution(row),
			);
		} catch {
			console.warn("Skipped invalid Work interaction inbox row", {
				interactionId: row.request.id,
				issues: [{ path: "request.requestedFromId", code: "missing" }],
			});
			return [];
		}
		return validInboxRow(
			WorkInteractionInboxRowSchema,
			{
				request: audit
					? {
							...request,
							subject: fitAuditText(
								request.subject,
								auditText.subject.maxLength,
							),
							prompt: fitAuditText(request.prompt, auditText.prompt.maxLength),
						}
					: request,
				effectiveState: row.effectiveState,
				canRespond:
					executorId !== undefined &&
					row.effectiveState === "open" &&
					row.request.targetType === "external_agent" &&
					row.request.targetId === executorId,
				canCancel: canCancel(row),
				workItem: row.workItem?.id ? row.workItem : null,
				responseCount: row.responseCount,
			},
			row.request.id,
		);
	});
}

export const listOutboxProcedure = readOs.listOutbox.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			creatorType: caller.type,
			creatorId: caller.id,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		return {
			data: ledgerRows(page.data, (row) => row.effectiveState === "open"),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);

/**
 * The same executor rule as reading one request: an external agent with the
 * live Attempt on a Work Item reads that Work's requests.
 */
async function liveExecutorOfWork(
	context: BaseContext,
	orgId: string,
	workItemId: string,
) {
	const actor = await verifiedActiveWorkActor(context, orgId).catch(() => null);
	return actor?.type === "external_agent" &&
		(await hasAuthoritativeExternalWorkItemAttempt(context.db, {
			orgId,
			workItemId,
			executorId: actor.id,
			sessionId: actor.sessionId,
			externalSessionKey: actor.externalSessionKey,
		}))
		? actor
		: null;
}

export const listAuditProcedure = readOs.listAudit.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const executor = input.workItemId
			? await liveExecutorOfWork(context, orgId, input.workItemId)
			: null;
		if (!executor)
			await requireOwnerAdminWorkReader(
				context,
				orgId,
				"Use your request inbox for requests addressed to you or your outbox for requests you created. Reading the organization-wide Work request audit",
			);
		const observedAt = new Date().toISOString();
		const page = await listWorkInteractionInbox(context.db, {
			orgId,
			excludeSessionCapture: true,
			states: input.states,
			kinds: input.kinds,
			urgency: input.urgency,
			workItemId: input.workItemId,
			projectId: input.projectId,
			cursor: input.cursor,
			limit: input.limit,
			observedAt,
		});
		return {
			data: ledgerRows(page.data, () => false, { executorId: executor?.id }),
			nextCursor: page.nextCursor,
			hasMore: page.hasMore,
			observedAt,
		};
	},
);

/** Questions expire after a day; older answers are not worth delivering. */
const UNDELIVERED_WINDOW_MS = 24 * 60 * 60 * 1000;

export const listUndeliveredProcedure = readOs.listUndelivered.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		const observedAt = new Date().toISOString();
		const rows = await listUndeliveredWorkInteractionResponses(context.db, {
			orgId,
			actor: { type: caller.type, id: caller.id },
			respondedAfter:
				input.respondedAfter ??
				new Date(Date.now() - UNDELIVERED_WINDOW_MS).toISOString(),
			interactionId: input.requestId,
			sessionId: input.sessionId,
			host: input.host,
			limit: input.limit,
		});
		const requests = new Map(
			(
				await getWorkInteractions(context.db, {
					orgId,
					interactionIds: rows.map((row) => row.interactionId),
				})
			).map((request) => [request.id, request]),
		);
		for (const row of rows) {
			const request = requests.get(row.interactionId);
			const changed =
				request &&
				(await recheckDecisionAction(context.db, request, observedAt));
			if (!changed) continue;
			// A replacement belongs to the person asked. The change description
			// can also contain a card ID addressed to that person.
			const detail =
				changed.requestId &&
				(caller.type !== "user" || caller.id !== request?.targetId)
					? "The facts behind the decision have changed."
					: changed.change;
			row.body = `Do not act on the earlier answer. ${detail}`;
		}
		return {
			data: rows.flatMap((row) =>
				row.sessionId
					? [
							{
								responseId: row.responseId,
								requestId: row.interactionId,
								subject: row.subject,
								body: row.body,
								respondedAt: row.respondedAt,
								sessionId: row.sessionId,
								host: row.host,
								workItemId: row.workItemId,
								projectId: row.projectId,
							},
						]
					: [],
			),
			observedAt,
		};
	},
);

export const ackDeliveryProcedure = writeOs.ackDelivery.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		if (input.via !== "handoff" && (input.handoffTo || input.handoffRef))
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"handoffTo and handoffRef are only valid with via=handoff",
			);
		const rows = await recordWorkInteractionDeliveries(context.db, {
			orgId,
			actor: { type: caller.type, id: caller.id },
			responseIds: input.responseIds,
			via: input.via,
			acknowledged: input.acknowledged,
			handoffTo: input.handoffTo,
			handoffRef: input.handoffRef,
			now: new Date().toISOString(),
		});
		return {
			data: rows.map((row) => ({
				responseId: row.responseId,
				requestId: row.interactionId,
				deliveredAt: row.deliveredAt,
				via: row.deliveredVia,
				acknowledgedAt: row.acknowledgedAt,
			})),
		};
	},
);

export const recordDraftDeliveryProcedure = writeOs.recordDraftDelivery.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const caller = await verifiedActiveWorkActor(context, orgId);
		try {
			const recorded = await recordAutoReplyDelivery(context.db, {
				orgId,
				interactionId: input.requestId,
				draftId: input.draftId,
				actor: { type: caller.type, id: caller.id },
				via: input.via,
				responseId: crypto.randomUUID(),
				now: new Date().toISOString(),
			});
			const request = await getWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
			});
			if (!request)
				throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
			if (recorded.created)
				await publishMcpInteractionResponse(context.env, {
					organizationId: orgId,
					requestId: request.id,
					responseId: recorded.response.id,
					respondedAt: recorded.response.respondedAt,
				});
			return {
				request: requestOutput(request),
				response: responseOutput(recorded.response),
				deliveredAt: recorded.deliveredAt,
				via: recorded.deliveredVia,
				created: recorded.created,
			};
		} catch (error) {
			rethrowInteractionError(error);
		}
	},
);
