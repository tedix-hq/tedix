import { buildExpiredRunQuestionReview } from "./run-block";
import { answersAsTarget } from "./delegated-approvals";
import { isFactsChangedReview } from "@tedix/api-contract/utils/deck-action-boundary";
import {
	auditWriteTable,
	auditReadColumns,
	auditReadTable,
	readAuditStores,
} from "../audit-delivery";
import { coreTable } from "../../core-store/client";
import { compareTimestampId, mergeLogStoreRows } from "../../utils/log-store";
import {
	anyIds,
	booleanValue,
	containsText,
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import {
	interactionAuditTime,
	interactionDay,
	interactionColumns,
	interactionJsonType,
	removeInteractionPaths,
} from "./interaction-store";
import { advancePlatformCronCheckpoint } from "../platform-cron-executions";
import { WorkInteractionConditionSchema } from "@tedix/api-contract/schemas/work-interactions";
import { buildWorkDecisionContinuationStatement } from "./comments";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	buildSupersededDecisionStatements,
	retireDecisionReviews,
} from "./decision-review-retirement";
import {
	decisionSourcesCurrent,
	DECISION_SOURCE_CHANGED,
} from "./decision-sources";
import {
	recordCardCreationEdges,
	recordDecisionResolutionEdges,
} from "../decision-graph-writers";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
	credentialCard,
} from "@tedix/api-contract/utils/card-secrets";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	notExists,
	or,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import { batchNonEmpty } from "../../utils/batch";
import {
	buildOutboundInteractionOverlaysStatement,
	parseOutboundInteractionOverlayRows,
	type OutboundInteractionOverlay,
} from "./outbound";
import {
	buildDecisionCardPresentationsStatement,
	formatDecisionCardPresentationRows,
} from "./card-presentation";
import { buildLatestReplyDraftsStatement } from "./reply-drafts";
import { isReviewWork } from "./human-wait";
import {
	buildWorkItemTitlesByShortIdsStatement,
	matchWorkItemTitlesByShortIds,
	normalizeWorkItemShortIds,
} from "./crud";
import { buildTediDisplayNamesByIdsStatement } from "../tedis";
import { buildExternalAgentSessionHarnessesByIdsStatement } from "../external-agent-identity/session-state";
import { buildCardSourceWorkStatement } from "../decision-graph";
import type { DbQueryClient } from "../../query-client";
import { agentSessionRequests as d1AgentSessionRequests } from "../../schema/agent-session-requests";
import { nextInteractionDigestAt } from "./interaction-digests";
import {
	workItems as d1WorkItems,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import {
	workInteractionAttention as d1WorkInteractionAttention,
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractionDecisionHistory as d1WorkInteractionDecisionHistory,
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
	type WorkInteractionKind,
	type WorkInteractionResponse,
	type WorkInteractionResponseKind,
	type WorkInteractionTargetType,
} from "../../schema/work-factory";
import { prefixedColumns } from "../../utils/select";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	sameCoordinationResponse,
	type InteractionSyncHead,
} from "../durable-sqlite/organization-interaction-rpc";
import type { WorkInteractionDeliveryRow } from "./interaction-deliveries";
import { policyPacks as d1PolicyPacks } from "../../schema/control-plane";
import {
	COORDINATION_TTL_DEFAULT_HOURS,
	COORDINATION_TTL_MAX_HOURS,
	COORDINATION_TTL_MIN_HOURS,
	REQUEST_TTL_DEFAULT_HOURS,
	REQUEST_TTL_MIN_HOURS,
	REQUEST_TTL_MAX_HOURS,
	humanReservedActionClasses,
} from "@tedix/api-contract/utils/approval-policy";
import { humanOnlyAskReasons } from "@tedix/api-contract/utils/human-only-ask";
import { cardScheduleDates } from "@tedix/api-contract/utils/card-schedule";
import {
	DEFAULT_DECK_ROUTING,
	DecisionEnvelopeSchema,
	matchesDeckClass,
} from "@tedix/api-contract/schemas/os-decision-deck";

import { platformCronCheckpoints as d1PlatformCronCheckpoints } from "../../schema/platform-cron-executions";
import { organizations as d1Organizations } from "../../schema/organizations";
import { tedis as d1Tedis } from "../../schema/tedis";

export type WorkInteractionAttentionRow =
	typeof d1WorkInteractionAttention.$inferSelect;
import {
	WorkControlError,
	requireActivePrincipal,
	requireExternalSession,
	requireProject,
	requireWorkCase,
	requireWorkItem,
} from "./factory-validation";
import { noteWorkItemChange } from "../../core-store/work-change";

export type InteractionActor = {
	type: "user" | "tedi" | "external_agent" | "system";
	id: string;
	sessionId?: string;
	externalSessionKey?: string;
};
export async function validateActor(
	db: DbQueryClient,
	orgId: string,
	actor: InteractionActor,
) {
	await requireActivePrincipal(db, { orgId, type: actor.type, id: actor.id });
	if (actor.type === "external_agent") {
		if (!actor.sessionId || !actor.externalSessionKey)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"External interaction actor requires exact session fence",
			);
		await requireExternalSession(db, {
			orgId,
			principalId: actor.id,
			sessionId: actor.sessionId,
			externalSessionKey: actor.externalSessionKey,
		});
	}
}
export interface CreateWorkInteractionParams {
	id: string;
	orgId: string;
	workItemId?: string | null;
	caseId?: string | null;
	projectId?: string | null;
	kind: WorkInteractionKind;
	subject: string;
	prompt: string;
	creator: InteractionActor;
	targetType: WorkInteractionTargetType;
	targetId: string;
	dueAt?: string | null;
	expiresAt?: string | null;
	notificationReason?: "update" | "failure" | "blocked_approval";
	reviewAfterDays?: number;
	metadata?: Record<string, JsonValue>;
	now: string;
}
export async function createWorkInteraction(
	db: DbQueryClient,
	p: CreateWorkInteractionParams,
): Promise<WorkInteraction> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	if (!p.workItemId && !p.caseId && !p.projectId)
		throw new WorkControlError(
			"NOT_FOUND",
			"Interaction requires work, case, or project context",
		);
	if (!p.targetType || !p.targetId)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Interaction requires an exact target type and id",
		);
	await validateActor(db, p.orgId, p.creator);
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: p.targetType,
		id: p.targetId,
	});
	const [work] = await Promise.all([
		p.workItemId
			? requireWorkItem(db, p.orgId, p.workItemId)
			: Promise.resolve(),
		p.caseId ? requireWorkCase(db, p.orgId, p.caseId) : Promise.resolve(),
		p.projectId ? requireProject(db, p.orgId, p.projectId) : Promise.resolve(),
	]);
	// Reuse the existing create surface for recipient-authorized restore; source content wins.
	const restore = p.metadata?.restoreExpiry;
	if (restore !== undefined) {
		if (
			!restore ||
			typeof restore !== "object" ||
			Array.isArray(restore) ||
			typeof restore.interactionId !== "string" ||
			typeof restore.receiptId !== "string" ||
			typeof restore.expectedVersion !== "number" ||
			!Number.isInteger(restore.expectedVersion) ||
			p.creator.type !== "user" ||
			p.targetType !== "user" ||
			p.targetId !== p.creator.id
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Restore requires the addressed person and an exact receipt and version",
			);
		const restored = await restoreExpiredWorkInteraction(db, {
			orgId: p.orgId,
			interactionId: restore.interactionId,
			receiptId: restore.receiptId,
			expectedVersion: restore.expectedVersion,
			actor: p.creator,
			now: p.now,
			id: p.id,
		});
		const row =
			restored &&
			(await getWorkInteraction(db, {
				orgId: p.orgId,
				interactionId: restored.id,
			}));
		if (!row)
			throw new WorkControlError(
				"CONFLICT",
				"This expiry was already restored or changed",
			);
		return row;
	}
	const machineUpdate =
		p.targetType === "user" &&
		p.kind === "coordination" &&
		(p.creator.type === "tedi" || p.creator.type === "external_agent");
	const deadline = [p.dueAt, work?.deadline, work?.dueDate]
		.filter((at): at is string => Boolean(at))
		.sort()[0];
	const urgent =
		p.notificationReason === "failure" ||
		p.notificationReason === "blocked_approval" ||
		Boolean(deadline && Date.parse(deadline) - Date.parse(p.now) < 86_400_000);
	const metadata = { ...p.metadata };
	if (metadata.resolveWhen !== undefined) {
		const condition = WorkInteractionConditionSchema.safeParse(
			metadata.resolveWhen,
		);
		if (!condition.success)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Invalid interaction clearing condition",
			);
		await requireWorkItem(db, p.orgId, condition.data.workItemId);
	}
	if (
		p.creator.type !== "user" &&
		typeof metadata.blockerWorkItemId === "string" &&
		metadata.resolveWhen === undefined
	) {
		await requireWorkItem(db, p.orgId, metadata.blockerWorkItemId);
		metadata.resolveWhen = {
			kind: "blocker_resolved",
			workItemId: metadata.blockerWorkItemId,
		};
	}
	delete metadata.notification;
	delete metadata.followThrough;
	if (
		p.targetType === "user" &&
		p.kind !== "coordination" &&
		(p.creator.type === "tedi" || p.creator.type === "external_agent")
	) {
		metadata.followThrough = {
			reviewAt: new Date(
				Date.parse(p.now) + (p.reviewAfterDays ?? 3) * 86_400_000,
			).toISOString(),
		};
	}
	if (machineUpdate)
		metadata.notification = {
			state: urgent ? "immediate" : "deferred",
			reason: urgent
				? (p.notificationReason ?? "deadline_under_24h")
				: "quiet_batch",
			deliverAt: urgent ? p.now : nextInteractionDigestAt(p.now),
		};
	const creatorSessionId =
		p.creator.sessionId ??
		(p.creator.type === "user" &&
		typeof p.metadata?.agentSession === "string" &&
		p.metadata.agentSession.length <= 300
			? p.metadata.agentSession
			: null);
	// Exact content and source/session fences preserve distinct choices and private asks.
	const equivalent = and(
		eq(workInteractions.orgId, p.orgId),
		eq(workInteractions.status, "open"),
		sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
		eq(workInteractions.creatorType, p.creator.type),
		eq(workInteractions.creatorId, p.creator.id),
		sql`${workInteractions.creatorSessionId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${creatorSessionId}`,
		sql`${workInteractions.creatorExternalSessionKey} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.creator.externalSessionKey ?? null}`,
		sql`${workInteractions.workItemId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.workItemId ?? null}`,
		sql`${workInteractions.caseId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.caseId ?? null}`,
		sql`${workInteractions.projectId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.projectId ?? null}`,
		eq(workInteractions.targetType, p.targetType),
		eq(workInteractions.targetId, p.targetId),
		eq(workInteractions.kind, p.kind),
		eq(workInteractions.subject, p.subject),
		eq(workInteractions.prompt, p.prompt),
		sql`${removeInteractionPaths(db, workInteractions.metadata, [["notification"], ["followThrough"]])} = ${removeInteractionPaths(db, jsonParameter(db, metadata), [["notification"], ["followThrough"]])}`,
		p.metadata?.blockerRouting
			? undefined
			: sql`${workInteractions.dueAt} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.dueAt ?? null} AND ${workInteractions.expiresAt} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.expiresAt ?? null}`,
	);
	const dedupe = ["question", "input"].includes(p.kind);
	const created = (
		await db
			.insert(workInteractions)
			.select(
				db
					.select({
						id: sql<string>`${p.id}`.as("id"),
						orgId: sql<string>`${p.orgId}`.as("org_id"),
						workItemId: sql<string | null>`${p.workItemId ?? null}`.as(
							"work_item_id",
						),
						caseId: sql<string | null>`${p.caseId ?? null}`.as("case_id"),
						projectId: sql<string | null>`${p.projectId ?? null}`.as(
							"project_id",
						),
						kind: sql<string>`${p.kind}`.as("kind"),
						status: sql<string>`'open'`.as("status"),
						subject: sql<string>`${p.subject}`.as("subject"),
						prompt: sql<string>`${p.prompt}`.as("prompt"),
						creatorType: sql<string>`${p.creator.type}`.as("creator_type"),
						creatorId: sql<string>`${p.creator.id}`.as("creator_id"),
						creatorSessionId: sql<string | null>`${creatorSessionId}`.as(
							"creator_session_id",
						),
						creatorExternalSessionKey: sql<
							string | null
						>`${p.creator.externalSessionKey ?? null}`.as(
							"creator_external_session_key",
						),
						targetType: sql<string>`${p.targetType}`.as("target_type"),
						targetId: sql<string>`${p.targetId}`.as("target_id"),
						dueAt: sql<string | null>`${p.dueAt ?? null}`.as("due_at"),
						expiresAt: sql<string | null>`${p.expiresAt ?? null}`.as(
							"expires_at",
						),
						resolutionFence: sql<null>`NULL`.as("resolution_fence"),
						createdAt: sql<string>`${p.now}`.as("created_at"),
						version: sql<number>`1`.as("version"),
						metadata: sql<string>`${jsonParameter(db, metadata)}`.as(
							"metadata",
						),
					})
					.from(sql`(SELECT 1)`)
					.where(
						dedupe
							? sql`NOT EXISTS (SELECT 1 FROM ${workInteractions} WHERE ${equivalent})`
							: sql`1=1`,
					),
			)
			.onConflictDoNothing({
				target: [workInteractions.orgId, workInteractions.id],
			})
			.returning(interactionColumns(db))
	)[0];
	if (!created && dedupe) {
		const [existing] = await db
			.select(interactionColumns(db))
			.from(workInteractions)
			.where(equivalent)
			.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
			.limit(1);
		if (existing) return existing;
	}
	if (!created) {
		const existing = await getWorkInteraction(db, {
			orgId: p.orgId,
			interactionId: p.id,
		});
		if (
			!existing ||
			existing.creatorType !== p.creator.type ||
			existing.creatorId !== p.creator.id ||
			existing.kind !== p.kind ||
			existing.workItemId !== (p.workItemId ?? null) ||
			existing.caseId !== (p.caseId ?? null) ||
			existing.projectId !== (p.projectId ?? null)
		)
			throw new WorkControlError(
				"CONFLICT",
				"Interaction ID already belongs to another request",
			);
		// A retry must preserve answers, revisions, delegation and notification state.
		return existing;
	}
	noteWorkItemChange(created.orgId, created.workItemId);
	await recordCardCreationEdges(db, created, work);
	return created;
}

interface RepositoryCiAlertParams {
	orgId: string;
	projectId: string;
	repository: string;
	branch: string;
	surface: string;
	sha: string;
	ownerTediId: string;
	escalationUserId: string;
	occurredAt?: string;
	now: string;
}

function repositoryCiScope(
	db: DbQueryClient,
	w: {
		orgId: SQLWrapper;
		projectId: SQLWrapper;
		metadata: SQLWrapper;
		repositoryObserver: SQLWrapper;
	},
	p: RepositoryCiAlertParams,
) {
	return and(
		eq(w.orgId, p.orgId),
		eq(w.projectId, p.projectId),
		sql`${w.repositoryObserver}=1`,
		sql`${jsonRead(db, w.metadata, ["event", "kind"])}='ci_red'`,
		sql`${jsonRead(db, w.metadata, ["event", "repository"])}=${p.repository}`,
		sql`${jsonRead(db, w.metadata, ["event", "branch"])}=${p.branch}`,
		sql`${jsonRead(db, w.metadata, ["event", "surface"])}=${p.surface}`,
	);
}

const ciAlertReason = "Failing checks need a decision after diagnosis";

export async function createRepositoryCiAlert(
	db: DbQueryClient,
	p: RepositoryCiAlertParams & {
		id: string;
		workItemId: string;
		subject: string;
		prompt: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractions = coreTable(db, d1WorkInteractions);
	await validateActor(db, p.orgId, { type: "tedi", id: p.ownerTediId });
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: "user",
		id: p.escalationUserId,
	});
	const work = await requireWorkItem(db, p.orgId, p.workItemId);
	const deadline = [work.deadline, work.dueDate]
		.filter((at): at is string => Boolean(at))
		.sort()[0];
	const urgent = Boolean(
		deadline && Date.parse(deadline) - Date.parse(p.now) < 86_400_000,
	);
	const metadata = JSON.stringify({
		reason: ciAlertReason,
		resolveWhen: { kind: "ci_green", workItemId: p.workItemId },
		notification: {
			state: urgent ? "immediate" : "deferred",
			reason: urgent ? "deadline_under_24h" : "quiet_batch",
			deliverAt: urgent ? p.now : nextInteractionDigestAt(p.now),
		},
	});
	const w = alias(workItems, "w");
	const a = alias(workInteractions, "a");
	const open = alias(workItems, "open_w");
	// work_items.id is the primary key, so the observation yields at most one row.
	await db
		.insert(workInteractions)
		.select(
			db
				.select({
					id: sql<string>`${p.id}`.as("id"),
					orgId: sql<string>`${p.orgId}`.as("org_id"),
					workItemId: sql<string>`${p.workItemId}`.as("work_item_id"),
					kind: sql<"coordination">`'coordination'`.as("kind"),
					subject: sql<string>`${p.subject}`.as("subject"),
					prompt: sql<string>`${p.prompt}`.as("prompt"),
					creatorType: sql<"tedi">`'tedi'`.as("creator_type"),
					creatorId: sql<string>`${p.ownerTediId}`.as("creator_id"),
					targetType: sql<"user">`'user'`.as("target_type"),
					targetId: sql<string>`${p.escalationUserId}`.as("target_id"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
					metadata: sql<
						Record<string, JsonValue>
					>`${coreStore(db) === "postgres" ? sql`${metadata}::text::jsonb` : sql`${metadata}`}`.as(
						"metadata",
					),
				})
				.from(w)
				.where(
					and(
						repositoryCiScope(db, w, p),
						eq(w.id, p.workItemId),
						inArray(w.disposition, ["proposed", "accepted"]),
						sql`${jsonRead(db, w.metadata, ["ciRecoveredAt"])} IS NULL`,
						notExists(
							db
								.select({ one: sql`1` })
								.from(a)
								.innerJoin(
									open,
									and(eq(open.orgId, a.orgId), eq(open.id, a.workItemId)),
								)
								.where(
									and(
										repositoryCiScope(db, open, p),
										eq(a.status, "open"),
										eq(a.kind, "coordination"),
										sql`${jsonRead(db, a.metadata, ["reason"])}=${ciAlertReason}`,
									),
								),
						),
					),
				),
		)
		.onConflictDoNothing();
	const created = await getWorkInteraction(db, {
		orgId: p.orgId,
		interactionId: p.id,
	});
	if (created) await recordCardCreationEdges(db, created, work);
}

/**
 * Keep the one open CI alert of a repository, branch and surface current.
 *
 * Only writes the deployed `work_interaction_*_guard` triggers accept: an open
 * request's subject and metadata (bar `notification`/`followThrough`) are
 * immutable, and a status change may not edit metadata. The red period's SHAs
 * and failure count therefore stay on the CI observations (`work_items`).
 * - red: restarts the coordination expiry window by stamping
 *   `metadata.notification.refreshedAt`; status and version stay unchanged;
 * - green: cancels the alert without touching its metadata.
 * Returns the alerts in scope it updated.
 */
export async function refreshRepositoryCiAlerts(
	db: DbQueryClient,
	p: RepositoryCiAlertParams & { green: boolean },
) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const scope = and(
		eq(workInteractions.orgId, p.orgId),
		eq(workInteractions.kind, "coordination"),
		eq(workInteractions.status, "open"),
		sql`${jsonRead(db, workInteractions.metadata, ["reason"])}=${ciAlertReason}`,
		eq(workInteractions.creatorType, "tedi"),
		eq(workInteractions.creatorId, p.ownerTediId),
		eq(workInteractions.targetType, "user"),
		eq(workInteractions.targetId, p.escalationUserId),
		// bound-params: SQL subquery binds a fixed scope, not one parameter per result
		inArray(
			workInteractions.workItemId,
			db
				.select({ id: workItems.id })
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.projectId, p.projectId),
						sql`${workItems.repositoryObserver}=1`,
						sql`${jsonRead(db, workItems.metadata, ["event", "kind"])}='ci_red'`,
						sql`${jsonRead(db, workItems.metadata, ["event", "repository"])}=${p.repository}`,
						sql`${jsonRead(db, workItems.metadata, ["event", "branch"])}=${p.branch}`,
						sql`${jsonRead(db, workItems.metadata, ["event", "surface"])}=${p.surface}`,
					),
				),
		),
	);
	if (!p.green)
		return db
			.update(workInteractions)
			.set({
				metadata: jsonWrite(
					db,
					workInteractions.metadata,
					["notification", "refreshedAt"],
					p.now,
				),
			})
			.where(scope)
			.returning(interactionColumns(db));
	return closeClearedInteractions(db, scope!, p.now, "CI checks are green.");
}

function interactionCondition(row: WorkInteraction) {
	if (row.metadata.resolveWhen !== undefined) return row.metadata.resolveWhen;
	if (typeof row.metadata.blockerWorkItemId === "string")
		return {
			kind: "blocker_resolved",
			workItemId: row.metadata.blockerWorkItemId,
		};
	if (row.kind === "coordination" && row.metadata.reason === ciAlertReason)
		return { kind: "ci_green", workItemId: row.workItemId };
	return undefined;
}

function clearingCondition(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const kind = sql`CASE WHEN ${interactionJsonType(db, workInteractions.metadata, ["resolveWhen"])} IS NOT NULL
		THEN ${jsonRead(db, workInteractions.metadata, ["resolveWhen", "kind"])}
		WHEN ${interactionJsonType(db, workInteractions.metadata, ["blockerWorkItemId"])}='text' THEN 'blocker_resolved'
		WHEN ${workInteractions.kind}='coordination' AND ${jsonRead(db, workInteractions.metadata, ["reason"])}=${ciAlertReason} THEN 'ci_green' END`;
	const workId = sql`CASE WHEN ${interactionJsonType(db, workInteractions.metadata, ["resolveWhen"])} IS NOT NULL
		THEN ${jsonRead(db, workInteractions.metadata, ["resolveWhen", "workItemId"])}
		WHEN ${interactionJsonType(db, workInteractions.metadata, ["blockerWorkItemId"])}='text' THEN ${jsonRead(db, workInteractions.metadata, ["blockerWorkItemId"])}
		ELSE ${workInteractions.workItemId} END`;
	return sql`EXISTS (SELECT 1 FROM ${workItems} cleared_work
		WHERE cleared_work.org_id=${workInteractions.orgId} AND cleared_work.id=${workId}
		AND (
			(${kind}='blocker_resolved' AND cleared_work.disposition='completed')
			OR (${kind}='ci_green'
				AND cleared_work.repository_observer=1
				AND ${jsonRead(db, sql`cleared_work.metadata`, ["event", "kind"])}='ci_red'
				AND ${interactionJsonType(db, sql`cleared_work.metadata`, ["ciRecoveredAt"])}='text')
		))`;
}

function clearedInteractionStatements(
	db: DbQueryClient,
	row: WorkInteraction,
	note: string,
	now: string,
	fence: string,
) {
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const auditEvents = auditWriteTable(db);
	const receipt = and(
		eq(workInteractions.orgId, row.orgId),
		eq(workInteractions.id, row.id),
		eq(workInteractions.resolutionFence, fence),
	);
	return [
		db.insert(auditEvents).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					organizationId: sql<string>`${row.orgId}`.as("organizationId"),
					actorId: sql<string>`'tedix'`.as("actorId"),
					actorType: sql<string>`'system'`.as("actorType"),
					action: sql<string>`'work.interaction.condition_cleared'`.as(
						"action",
					),
					resourceType: sql<string>`'work_interaction'`.as("resourceType"),
					resourceId: workInteractions.id,
					metadata:
						sql<string>`${jsonParameter(db, { note, condition: interactionCondition(row) ?? null, fence })}`.as(
							"metadata",
						),
					timestamp: sql<Date>`${interactionAuditTime(db, now)}`.as(
						"timestamp",
					),
				})
				.from(workInteractions)
				.where(receipt),
		),
		...(row.workItemId && row.metadata.schema !== "tedix.decision-capture.v1"
			? [
					db.insert(workItemComments).select(
						db
							.select({
								id: sql<string>`${crypto.randomUUID()}`.as("id"),
								workItemId: workInteractions.workItemId,
								orgId: workInteractions.orgId,
								authorType: sql<string>`'system'`.as("authorType"),
								authorId: sql<string>`'tedix'`.as("authorId"),
								body: sql<string>`${`Closed request: ${row.subject}. ${note}`}`.as(
									"body",
								),
								metadata:
									sql<string>`${jsonParameter(db, { source: "interaction-condition", requestId: row.id, fence })}`.as(
										"metadata",
									),
								createdAt: sql<string>`${now}`.as("createdAt"),
							})
							.from(workInteractions)
							.where(receipt),
					),
				]
			: []),
	];
}

async function closeClearedInteractions(
	db: DbQueryClient,
	eligible: SQLWrapper,
	now: string,
	note?: string,
	limit = 50,
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const rows = await db
		.select(interactionColumns(db))
		.from(workInteractions)
		.where(sql`${eligible}`)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(limit);
	const closed: WorkInteraction[] = [];
	const statements = [];
	const updateIndexes: number[] = [];
	for (const row of rows) {
		const condition = WorkInteractionConditionSchema.safeParse(
			interactionCondition(row),
		);
		if (!note && !condition.success) continue;
		const fence = crypto.randomUUID();
		updateIndexes.push(statements.length);
		statements.push(
			db
				.update(workInteractions)
				.set({
					status: "cancelled",
					cancelledAt: now,
					resolutionFence: fence,
					version: sql`${workInteractions.version}+1`,
				})
				.where(
					and(
						sql`${eligible}`,
						eq(workInteractions.orgId, row.orgId),
						eq(workInteractions.id, row.id),
						eq(workInteractions.version, row.version),
					),
				)
				.returning(interactionColumns(db)),
			...clearedInteractionStatements(
				db,
				row,
				note ??
					(condition.success && condition.data.kind === "ci_green"
						? "CI checks are green."
						: "The blocker Work is completed."),
				now,
				fence,
			),
		);
	}
	if (!statements.length) return closed;
	const results = await db.batch(
		statements as [(typeof statements)[number], ...typeof statements],
	);
	const originals = new Map<string, string[]>();
	for (const index of updateIndexes) {
		const result = results[index];
		const updated = Array.isArray(result) ? result[0] : undefined;
		if (!updated) continue;
		closed.push(updated);
		const ids = originals.get(updated.orgId) ?? [];
		ids.push(updated.id);
		originals.set(updated.orgId, ids);
	}
	for (const [orgId, originalIds] of originals) {
		await retireDecisionReviews(db, {
			orgId,
			originalIds,
			now,
		});
	}
	return closed;
}

/** Recheck canonical, tenant-scoped facts; never answer on a person's behalf. */
export async function reconcileWorkInteractionConditions(
	db: DbQueryClient,
	p: {
		orgId?: string;
		targetType?: WorkInteractionTargetType;
		targetId?: string;
		now: string;
		limit: number;
	},
): Promise<{ closed: number }> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const platformCronCheckpoints = coreTable(db, d1PlatformCronCheckpoints);
	const organizations = coreTable(db, d1Organizations);
	const limit = Math.min(50, Math.max(0, p.limit));
	if (!limit) return { closed: 0 };
	if (!p.orgId) {
		const scheduleId = "work-interaction-conditions:v1";
		const [previous] = await db
			.select()
			.from(platformCronCheckpoints)
			.where(eq(platformCronCheckpoints.scheduleId, scheduleId))
			.limit(1);
		if (previous && previous.through >= p.now) return { closed: 0 };
		// Rotate tenant ranges so maintenance never scans global interaction history.
		let orgs = await db
			.select({ id: organizations.id })
			.from(organizations)
			.where(sql`${organizations.id}>${previous?.cursor?.key ?? ""}`)
			.orderBy(asc(organizations.id))
			.limit(10);
		if (!orgs.length && previous?.cursor?.key)
			orgs = await db
				.select({ id: organizations.id })
				.from(organizations)
				.orderBy(asc(organizations.id))
				.limit(10);
		if (!orgs.length) return { closed: 0 };
		let closed = 0;
		let lastOrg = previous?.cursor?.key ?? "";
		for (const org of orgs) {
			if (closed >= limit) break;
			const result = await reconcileWorkInteractionConditions(db, {
				...p,
				orgId: org.id,
				limit: limit - closed,
			});
			closed += result.closed;
			lastOrg = org.id;
		}
		const cursor = {
			changedAt: p.now,
			key: lastOrg,
			tediId: crypto.randomUUID(),
		};
		await advancePlatformCronCheckpoint(db, {
			scheduleId,
			through: p.now,
			cursor,
			mode: "newer",
		});
		return { closed };
	}
	const eligible = and(
		eq(workInteractions.orgId, p.orgId),
		p.targetType ? eq(workInteractions.targetType, p.targetType) : undefined,
		p.targetId ? eq(workInteractions.targetId, p.targetId) : undefined,
		eq(workInteractions.status, "open"),
		inArray(workInteractions.creatorType, ["system", "tedi", "external_agent"]),
		clearingCondition(db),
	);
	const rows = await closeClearedInteractions(
		db,
		eligible!,
		p.now,
		undefined,
		limit,
	);
	return { closed: rows.length };
}

export interface RespondWorkInteractionParams {
	id: string;
	/** Internal owner-store mirror; never accepted from a public input. */
	resolutionFence?: string;
	orgId: string;
	interactionId: string;
	expectedVersion: number;
	responder: {
		type: WorkInteractionTargetType;
		id: string;
		sessionId?: string;
		externalSessionKey?: string;
	};
	responseKind: WorkInteractionResponseKind;
	body: string;
	artifactRef?: string | null;
	artifactVersion?: string | null;
	artifactDigest?: string | null;
	resolvesRequest: boolean;
	metadata?: Record<string, JsonValue>;
	now: string;
}
/** Mirrors the kind check in `work_interaction_response_insert_guard`. */
const RESPONSE_KINDS_BY_REQUEST_KIND: Record<
	WorkInteractionKind,
	readonly WorkInteractionResponseKind[]
> = {
	question: ["answer"],
	input: ["input_provided"],
	handoff: ["handoff_accepted", "handoff_declined"],
	coordination: ["coordination_update"],
};
/**
 * The tedi auto reply that resolved a user's question, when the question is
 * resolved and that is how; null otherwise. Such a question still takes the
 * asked user's correction (a non-resolving answer naming it).
 */
export async function autoReplyToCorrect(
	db: DbQueryClient,
	request: Pick<
		WorkInteraction,
		"orgId" | "id" | "status" | "kind" | "targetType"
	>,
): Promise<WorkInteractionResponse | null> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	if (
		request.status !== "resolved" ||
		request.kind !== "question" ||
		request.targetType !== "user"
	)
		return null;
	const [row] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, request.orgId),
				eq(workInteractionResponses.interactionId, request.id),
				eq(workInteractionResponses.resolvesRequest, true),
				eq(workInteractionResponses.responderType, "tedi"),
				sql`${jsonRead(db, workInteractionResponses.metadata, ["draftOutcome"])}='auto'`,
			),
		)
		.limit(1);
	return row ?? null;
}

export async function respondToWorkInteraction(
	db: DbQueryClient,
	p: RespondWorkInteractionParams,
): Promise<WorkInteractionResponse> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const workInteractionDeliveries = coreTable(db, d1WorkInteractionDeliveries);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const auditEvents = auditWriteTable(db);
	if (containsCardSecret([p.body, p.metadata]))
		throw new WorkControlError("INVALID_TRANSITION", CARD_SECRET_MESSAGE);
	await validateActor(db, p.orgId, p.responder);
	const request = (
		await db
			.select(interactionColumns(db))
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.interactionId),
					eq(workInteractions.version, p.expectedVersion),
					sql`(${workInteractions.status}='open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now}) OR ${workInteractions.status}='resolved')`,
				),
			)
			.limit(1)
	)[0];
	if (!request)
		throw new WorkControlError(
			"CONFLICT",
			"Interaction is no longer respondable",
		);
	noteWorkItemChange(p.orgId, request.workItemId);
	if (!(await answersAsTarget(db, p.orgId, request, p.responder)))
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Responder is not the request target",
		);
	// A resolved question takes only the asked user's correction of a tedi's
	// auto reply; the trigger mirrors this.
	const corrects =
		request.status === "resolved"
			? await autoReplyToCorrect(db, request)
			: null;
	if (request.status === "resolved" && !corrects)
		throw new WorkControlError(
			"CONFLICT",
			"Interaction is no longer respondable",
		);
	const acceptedKinds = RESPONSE_KINDS_BY_REQUEST_KIND[request.kind];
	if (!acceptedKinds.includes(p.responseKind))
		throw new WorkControlError(
			"INVALID_TRANSITION",
			`A ${request.kind} request takes responseKind ${acceptedKinds.join(" or ")}, not ${p.responseKind}`,
		);
	const resolvesRequest = corrects ? false : p.resolvesRequest;
	const effect = p.metadata?.decisionEffect;
	const effectReceipt =
		effect && typeof effect === "object" && !Array.isArray(effect)
			? effect
			: null;
	// An effect may itself update a cited task. Its completion uses the source check
	// made at the persisted claim, never a client-supplied completion receipt alone.
	const claimedEffect =
		effectReceipt &&
		["succeeded", "failed"].includes(String(effectReceipt.status))
			? (
					await listWorkInteractionResponses(db, {
						orgId: p.orgId,
						interactionId: request.id,
						limit: 100,
					})
				).some((response) => {
					const started = response.metadata.decisionEffect;
					return (
						response.resolvedRequestVersion === p.expectedVersion &&
						response.responderType === p.responder.type &&
						response.responderId === p.responder.id &&
						started &&
						typeof started === "object" &&
						!Array.isArray(started) &&
						started.status === "started" &&
						started.kind === effectReceipt.kind
					);
				})
			: false;
	if (
		(resolvesRequest || effectReceipt?.status === "started") &&
		!claimedEffect &&
		!(await decisionSourcesCurrent(db, p.orgId, request, {
			reviewedThrough:
				typeof p.metadata?.reviewedChangesThrough === "string"
					? p.metadata.reviewedChangesThrough
					: undefined,
		}))
	)
		throw new WorkControlError("CONFLICT", DECISION_SOURCE_CHANGED);
	const laneAction = p.metadata?.laneAction;
	const follow = request.metadata.followThrough;
	const lane =
		request.metadata.laneHandoff ??
		(follow && typeof follow === "object" && !Array.isArray(follow)
			? follow.laneHandoff
			: undefined);
	const isLane = lane && typeof lane === "object" && !Array.isArray(lane);
	if (
		laneAction !== undefined &&
		(!isLane ||
			!["done", "snooze"].includes(String(laneAction)) ||
			p.responder.type !== "user" ||
			(laneAction === "snooze" ? resolvesRequest : !resolvesRequest))
	)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Done resolves a lane ask; Snooze keeps it open for one day",
		);
	const metadata = corrects
		? { ...p.metadata, corrects: corrects.id }
		: (p.metadata ?? {});
	const accessGrants =
		request.metadata.connectionAccess &&
		resolvesRequest &&
		p.responseKind === "handoff_accepted"
			? await (
					await import("../connection-access-requests")
				).buildConnectionAccessGrantStatements(db, request, p.id, p.responder)
			: undefined;
	const resolutionFence = p.resolutionFence ?? crypto.randomUUID();
	const resolvedVersion = p.expectedVersion + 1;
	const responseInsert = db
		.insert(workInteractionResponses)
		.select(
			db
				.select({
					id: sql<string>`${p.id}`.as("id"),
					orgId: workInteractions.orgId,
					interactionId: workInteractions.id,
					resolvedRequestVersion: sql<number>`${resolvedVersion}`.as(
						"resolved_request_version",
					),
					resolutionFence: sql<string>`${resolutionFence}`.as(
						"resolution_fence",
					),
					responderType: sql<typeof p.responder.type>`${p.responder.type}`.as(
						"responder_type",
					),
					responderId: sql<string>`${p.responder.id}`.as("responder_id"),
					responderSessionId: sql<
						string | null
					>`${p.responder.sessionId ?? null}`.as("responder_session_id"),
					responderExternalSessionKey: sql<
						string | null
					>`${p.responder.externalSessionKey ?? null}`.as(
						"responder_external_session_key",
					),
					body: sql<string>`${p.body}`.as("body"),
					responseKind: sql<typeof p.responseKind>`${p.responseKind}`.as(
						"response_kind",
					),
					artifactRef: sql<string | null>`${p.artifactRef ?? null}`.as(
						"artifact_ref",
					),
					artifactVersion: sql<string | null>`${p.artifactVersion ?? null}`.as(
						"artifact_version",
					),
					artifactDigest: sql<string | null>`${p.artifactDigest ?? null}`.as(
						"artifact_digest",
					),
					resolvesRequest:
						sql<boolean>`${booleanValue(db, resolvesRequest)}`.as(
							"resolves_request",
						),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, metadata)}`.as("metadata"),
					respondedAt: sql<string>`${p.now}`.as("responded_at"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						accessGrants?.valid,
						corrects
							? eq(workInteractions.status, "resolved")
							: and(
									eq(workInteractions.status, "open"),
									sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
								),
						// The target checked above (never null), fenced by the version;
						// the trigger re-checks the responder against it.
						and(
							eq(workInteractions.targetType, request.targetType!),
							eq(workInteractions.targetId, request.targetId!),
						),
					),
				),
		)
		.returning();
	let response: WorkInteractionResponse;
	try {
		const [responses] = await db.batch([
			responseInsert,
			// A closure that asks for no delivery (`metadata.delivery: "none"`) is
			// ledgered with the answer as already settled (no channel), so no
			// client wakes or hands off for it; the overlay reads the marker from
			// the answer. The receipt commits with the response or not at all.
			...(metadata.delivery === "none"
				? [
						db
							.insert(workInteractionDeliveries)
							.select(
								db
									.select({
										orgId: workInteractionResponses.orgId,
										responseId: workInteractionResponses.id,
										interactionId: workInteractionResponses.interactionId,
										deliveredAt: sql<string>`${p.now}`.as("delivered_at"),
										deliveredVia: sql<string | null>`${null}`.as(
											"delivered_via",
										),
										acknowledgedAt: sql<string | null>`${null}`.as(
											"acknowledged_at",
										),
										handoffTo: sql<string | null>`${null}`.as("handoff_to"),
										handoffRef: sql<string | null>`${null}`.as("handoff_ref"),
										updatedAt: sql<string>`${p.now}`.as("updated_at"),
									})
									.from(workInteractionResponses)
									.where(
										and(
											eq(workInteractionResponses.orgId, p.orgId),
											eq(workInteractionResponses.id, p.id),
											eq(
												workInteractionResponses.resolutionFence,
												resolutionFence,
											),
										),
									),
							)
							.onConflictDoNothing(),
					]
				: []),
			...(resolvesRequest && isFactsChangedReview(request)
				? buildSupersededDecisionStatements(
						db,
						{
							orgId: p.orgId,
							originalId: String(request.metadata.replacesDecisionId),
							reviewId: request.id,
							now: p.now,
							actorId: p.responder.id,
							actorType: p.responder.type,
						},
						sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND r.resolution_fence=${resolutionFence} AND r.resolves_request=${booleanValue(db, true)})`,
					)
				: []),
			...((resolvesRequest || effectReceipt?.status === "started") &&
			request.metadata.delegatedApproval &&
			p.responder.type !== "user"
				? [
						db.insert(auditEvents).select(
							db
								.select({
									id: sql<string>`${`delegated-decision:${p.id}`}`.as("id"),
									organizationId: workInteractionResponses.orgId,
									actorId: workInteractionResponses.responderId,
									actorType: workInteractionResponses.responderType,
									action:
										sql<string>`${resolvesRequest ? "work_interaction.delegated_decision" : "work_interaction.delegated_decision_started"}`.as(
											"action",
										),
									resourceType: sql<string>`'work_interaction'`.as(
										"resource_type",
									),
									resourceId: workInteractionResponses.interactionId,
									metadata: sql<
										Record<string, JsonValue>
									>`${jsonParameter(db, { responseId: p.id, receipt: request.metadata.delegatedApproval, reason: p.body, cardAction: p.metadata?.cardAction ?? null })}`.as(
										"metadata",
									),
									timestamp: sql<Date>`${interactionAuditTime(db, p.now)}`.as(
										"timestamp",
									),
								})
								.from(workInteractionResponses)
								.where(
									and(
										eq(workInteractionResponses.orgId, p.orgId),
										eq(workInteractionResponses.id, p.id),
									),
								),
						),
					]
				: []),
			...(request.workItemId &&
			request.kind !== "coordination" &&
			resolvesRequest &&
			p.responder.type === "user" &&
			p.metadata?.delivery !== "none"
				? [
						buildWorkDecisionContinuationStatement(
							db,
							{
								orgId: p.orgId,
								workItemId: request.workItemId,
								kind: "answer",
								requestId: request.id,
								responseId: p.id,
								at: p.now,
								body: p.body,
							},
							sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id})`,
						),
					]
				: []),
			...(accessGrants?.statements ?? []),
			...(p.metadata?.cardAction === "ask_changes"
				? [
						db
							.update(workInteractions)
							.set({
								metadata: removeInteractionPaths(
									db,
									jsonWrite(
										db,
										workInteractions.metadata,
										["followThrough", "reviewAt"],
										p.now,
									),
									[["followThrough", "reviewWakeVersion"]],
								),
							})
							.where(
								and(
									eq(workInteractions.orgId, p.orgId),
									eq(workInteractions.id, p.interactionId),
									sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.id=${p.id} AND r.org_id=${p.orgId})`,
								),
							),
					]
				: []),
			...(isLane
				? [
						db
							.update(workInteractions)
							.set({
								metadata: jsonWrite(
									db,
									workInteractions.metadata,
									["followThrough", "snoozedUntil"],
									laneAction === "snooze"
										? new Date(Date.parse(p.now) + 86_400_000).toISOString()
										: p.now,
								),
							})
							.where(
								and(
									eq(workInteractions.orgId, p.orgId),
									eq(workInteractions.id, p.interactionId),
									sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id})`,
								),
							),
						db
							.update(agentSessionRequests)
							.set({
								status: resolvesRequest ? "done" : "waiting_on_user",
								statusChangedAt: p.now,
								updatedAt: p.now,
							})
							.where(
								and(
									eq(agentSessionRequests.organizationId, p.orgId),
									eq(agentSessionRequests.userId, p.responder.id),
									eq(
										agentSessionRequests.evidence,
										`/work/interactions/${p.interactionId}`,
									),
									sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id})`,
								),
							),
					]
				: []),
			db
				.update(workInteractions)
				.set({
					metadata: removeInteractionPaths(db, workInteractions.metadata, [
						["followThrough", "receipt"],
					]),
				})
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						sql`${interactionJsonType(db, workInteractions.metadata, ["followThrough", "receipt"])} IS NOT NULL`,
						sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND (r.resolves_request=${booleanValue(db, true)} OR ${jsonRead(db, sql`r.metadata`, ["corrects"])} IS NOT NULL))`,
					),
				),
		]);
		if (!responses[0]) throw new Error("lost race");
		response = responses[0];
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		throw new WorkControlError(
			"CONFLICT",
			cause === "lost race" || /resolution race|stale/.test(cause)
				? "Interaction response lost its resolution race"
				: `Interaction response was rejected: ${cause}`,
		);
	}
	if (
		p.responder.type === "user" &&
		(resolvesRequest || corrects) &&
		request.kind !== "coordination"
	)
		await recordDecisionResolutionEdges(db, {
			orgId: p.orgId,
			cardId: request.id,
			decisionId: response.id,
			workItemId: request.workItemId,
			occurredAt: response.respondedAt,
			source: "card_resolution",
			evidenceRef: `work-interaction-response:${response.id}`,
			note: response.body,
		});
	if (resolvesRequest)
		await retireDecisionReviews(db, {
			orgId: p.orgId,
			originalId: request.id,
			now: p.now,
		});
	return response;
}
/** One explicit handoff by the human currently asked to answer, never impersonation. */
export async function delegateWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		actor: InteractionActor;
		tediId: string;
		now: string;
		/** Why the person handed it over; the tedi decides in its own name. */
		reason?: string;
		via?: "steward";
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const tedis = coreTable(db, d1Tedis);
	if (p.actor.type !== "user")
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the requested human can delegate a question",
		);
	await validateActor(db, p.orgId, p.actor);
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: "tedi",
		id: p.tediId,
	});
	const activeTedi = (
		await db
			.select({ id: tedis.id })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, p.orgId),
					eq(tedis.id, p.tediId),
					eq(tedis.status, "active"),
					isNull(tedis.retiredAt),
				),
			)
			.limit(1)
	)[0];
	if (!activeTedi)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Question delegation requires an active tedi",
		);
	const request = await getWorkInteraction(db, {
		orgId: p.orgId,
		interactionId: p.interactionId,
	});
	if (
		!request ||
		request.targetType !== "user" ||
		request.targetId !== p.actor.id
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the request target can delegate it",
		);
	const row = (
		await db
			.update(workInteractions)
			.set({
				targetType: "tedi",
				targetId: p.tediId,
				metadata: {
					...request.metadata,
					delegation: {
						fromType: "user",
						fromId: p.actor.id,
						toTediId: p.tediId,
						delegatedAt: p.now,
						...(p.reason ? { reason: p.reason } : {}),
						...(p.via ? { via: p.via } : {}),
					},
				},
				version: sql`${workInteractions.version}+1`,
			})
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.interactionId),
					eq(workInteractions.version, p.expectedVersion),
					eq(workInteractions.kind, "question"),
					eq(workInteractions.status, "open"),
					eq(workInteractions.targetType, "user"),
					eq(workInteractions.targetId, p.actor.id),
					sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
				),
			)
			.returning(interactionColumns(db))
	)[0];
	if (!row)
		throw new WorkControlError("CONFLICT", "Question is no longer delegatable");
	return row;
}

export async function cancelWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		actor: InteractionActor;
		/** An active owner or admin may close any open question in the organization. */
		actorIsAdmin?: boolean;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const ownerWork = alias(coreTable(db, d1WorkItems), "owner_work");
	await validateActor(db, p.orgId, p.actor);
	const resolutionFence = crypto.randomUUID();
	const isCreator = and(
		eq(workInteractions.creatorType, p.actor.type),
		eq(workInteractions.creatorId, p.actor.id),
	);
	// The person or agent a question asks may withdraw it as well as its creator.
	const isRecipient = and(
		sql`${workInteractions.targetType} = ${p.actor.type}`,
		eq(workInteractions.targetId, p.actor.id),
	);
	// The accountable owner of the Work may close a request that asks one of the
	// Work's agents (a reminder), since only that agent can answer it.
	const isWorkOwnerOfAgentRequest = and(
		sql`${workInteractions.targetType} IN ('tedi', 'external_agent')`,
		exists(
			db
				.select({ one: sql`1` })
				.from(ownerWork)
				.where(
					and(
						eq(ownerWork.orgId, workInteractions.orgId),
						eq(ownerWork.id, workInteractions.workItemId),
						sql`${ownerWork.accountableOwnerType} = ${p.actor.type}`,
						eq(ownerWork.accountableOwnerId, p.actor.id),
					),
				),
		),
	);
	const row = (
		await db
			.update(workInteractions)
			.set({
				status: "cancelled",
				cancelledAt: p.now,
				resolutionFence,
				version: sql`${workInteractions.version}+1`,
			})
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.interactionId),
					eq(workInteractions.version, p.expectedVersion),
					eq(workInteractions.status, "open"),
					...(p.actorIsAdmin
						? []
						: [or(isCreator, isRecipient, isWorkOwnerOfAgentRequest)]),
				),
			)
			.returning(interactionColumns(db))
	)[0];
	if (!row) {
		const current = (
			await db
				.select({
					status: workInteractions.status,
					version: workInteractions.version,
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
					),
				)
				.limit(1)
		)[0];
		throw new WorkControlError(
			"CONFLICT",
			!current
				? "Interaction not found"
				: current.status !== "open"
					? `Interaction is already ${current.status}`
					: current.version !== p.expectedVersion
						? `Interaction changed (now version ${current.version}); reload and retry`
						: "Interaction is not cancellable by this actor: only its creator, the one it asks, or an owner or admin can close it",
		);
	}
	await retireDecisionReviews(db, {
		orgId: p.orgId,
		originalId: row.id,
		now: p.now,
	});
	noteWorkItemChange(p.orgId, row.workItemId);
	return row;
}
export interface SetWorkInteractionAttentionParams {
	orgId: string;
	interactionId: string;
	kind: WorkInteractionAttentionRow["kind"];
	need: string | null;
	asks: number | null;
	decidedAt: string;
}

/** Store (or replace) the attention verdict of one question. */
export async function setWorkInteractionAttention(
	db: DbQueryClient,
	p: SetWorkInteractionAttentionParams,
): Promise<void> {
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	const values = {
		kind: p.kind,
		need: p.need,
		asks: p.asks,
		decidedAt: p.decidedAt,
	};
	await db
		.insert(workInteractionAttention)
		.values({ orgId: p.orgId, interactionId: p.interactionId, ...values })
		.onConflictDoUpdate({
			target: [
				workInteractionAttention.orgId,
				workInteractionAttention.interactionId,
			],
			set: values,
		});
}

/** The attention verdict of one question, or null when none was stored. */
export async function getWorkInteractionAttention(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
): Promise<WorkInteractionAttentionRow | null> {
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	return (
		(
			await db
				.select()
				.from(workInteractionAttention)
				.where(
					and(
						eq(workInteractionAttention.orgId, p.orgId),
						eq(workInteractionAttention.interactionId, p.interactionId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

/**
 * Expire an open question now: the lifecycle's non-destructive close. It
 * neither answers nor cancels the question. Null when it is no longer open at
 * `expectedVersion`.
 */
export async function expireWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return (
		(
			await db
				.update(workInteractions)
				.set({
					status: "expired",
					expiredAt: p.now,
					resolutionFence: crypto.randomUUID(),
					version: sql`${workInteractions.version}+1`,
				})
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						eq(workInteractions.status, "open"),
					),
				)
				.returning({ id: workInteractions.id })
		)[0] ?? null
	);
}

function supportDraftCandidateSource(db: DbQueryClient) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return and(
		sql`${interactionJsonType(db, workInteractions.metadata, ["supportTicketId"])} = 'text'`,
		sql`${interactionJsonType(db, workInteractions.metadata, ["supportVersion"])} = 'integer'`,
		or(
			sql`${workInteractions.source} = 'support-draft'`,
			and(
				sql`${workInteractions.source} = 'night-source-adapter'`,
				sql`${jsonRead(db, workInteractions.metadata, ["originalSource"])} = 'support-work-draft'`,
				sql`${jsonRead(db, workInteractions.metadata, ["sourceKey"])} = 'support-draft:' || (${jsonRead(db, workInteractions.metadata, ["supportTicketId"])}) || ':' || (${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")})`,
				sql`${jsonRead(db, workInteractions.metadata, ["decisionDeck", "classId"])} = 'support.reply'`,
				sql`${jsonRead(db, workInteractions.metadata, ["decisionDeck", "kind"])} = 'outbound'`,
			),
		),
	);
}

function supportDraftSupersession(
	db: DbQueryClient,
	now: string,
	supersededBy: string,
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return {
		status: "expired" as const,
		expiredAt: now,
		resolutionFence: crypto.randomUUID(),
		version: sql`${workInteractions.version}+1`,
		metadata: jsonWrite(db, workInteractions.metadata, ["supersession"], {
			reason: "newer_support_draft",
			supersededBy,
			at: now,
		}),
	};
}

/** Retain previous drafts as expired history, without answering for the recipient. */
export async function supersedeSupportDraftInteractions(
	db: DbQueryClient,
	p: { orgId: string; ticketId: string; targetId: string; now: string },
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const sameSource = and(
		eq(workInteractions.orgId, p.orgId),
		eq(workInteractions.targetType, "user"),
		eq(workInteractions.targetId, p.targetId),
		sql`${jsonRead(db, workInteractions.metadata, ["supportTicketId"])} = ${p.ticketId}`,
		supportDraftCandidateSource(db),
	);
	const [latest] = await db
		.select({ id: workInteractions.id, metadata: workInteractions.metadata })
		.from(workInteractions)
		.where(and(sameSource, sql`${workInteractions.source} = 'support-draft'`))
		.orderBy(
			desc(
				sql`${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")}`,
			),
			desc(workInteractions.id),
		)
		.limit(1);
	if (!latest) return [];
	return db
		.update(workInteractions)
		.set(supportDraftSupersession(db, p.now, latest.id))
		.where(
			and(
				sameSource,
				eq(workInteractions.status, "open"),
				sql`${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")} < ${latest.metadata.supportVersion}`,
			),
		)
		.returning({ id: workInteractions.id });
}

/** Select only obsolete candidates, so bounded refreshes cannot starve later tickets. */
export async function sweepSupersededSupportDraftInteractions(
	db: DbQueryClient,
	p: {
		orgId: string;
		targetId: string;
		projectId?: string;
		now: string;
		limit: number;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const newer = alias(workInteractions, "newer_support_draft");
	const replacement = db
		.select({ id: newer.id })
		.from(newer)
		.where(
			and(
				eq(newer.orgId, p.orgId),
				eq(newer.targetType, "user"),
				eq(newer.targetId, p.targetId),
				sql`${newer.source} = 'support-draft'`,
				sql`${interactionJsonType(db, newer.metadata, ["supportVersion"])} = 'integer'`,
				sql`${jsonRead(db, newer.metadata, ["supportTicketId"])} = ${jsonRead(db, workInteractions.metadata, ["supportTicketId"])}`,
				sql`${jsonRead(db, newer.metadata, ["supportVersion"], "number")} > ${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")}`,
			),
		)
		.orderBy(
			desc(sql`${jsonRead(db, newer.metadata, ["supportVersion"], "number")}`),
			desc(newer.id),
		)
		.limit(1);
	const rows = await db
		.select({
			id: workInteractions.id,
			version: workInteractions.version,
			supersededBy: sql<string>`(${replacement})`.as("superseded_by"),
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, p.targetId),
				eq(workInteractions.status, "open"),
				supportDraftCandidateSource(db),
				exists(replacement),
				p.projectId
					? or(
							eq(workInteractions.projectId, p.projectId),
							exists(
								db
									.select({ id: workItems.id })
									.from(workItems)
									.where(
										and(
											eq(workItems.orgId, p.orgId),
											eq(workItems.id, workInteractions.workItemId),
											eq(workItems.projectId, p.projectId),
										),
									),
							),
						)
					: undefined,
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(p.limit + 1);
	const selected = rows.slice(0, p.limit);
	const [first, ...rest] = selected.map((row) =>
		db
			.update(workInteractions)
			.set(supportDraftSupersession(db, p.now, row.supersededBy))
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, row.id),
					eq(workInteractions.version, row.version),
					eq(workInteractions.status, "open"),
				),
			)
			.returning({ id: workInteractions.id }),
	);
	const closed = first ? await db.batch([first, ...rest]) : [];
	return {
		superseded: closed.reduce((count, rows) => count + rows.length, 0),
		scanned: selected.length,
		hasMore: rows.length > p.limit,
	};
}

/**
 * The organization's `governancePolicy.coordinationTtlHours` from its newest
 * active policy pack, else the published system default, else 48 h; clamped
 * like `parseKernelGovernancePolicy`. Correlated on the outer interaction row.
 */
function interactionTtlHoursSql(db: DbQueryClient, request = false) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const policyPacks = coreTable(db, d1PolicyPacks);
	const field = [
		"governancePolicy",
		request ? "requestTtlHours" : "coordinationTtlHours",
	];
	const min = request ? REQUEST_TTL_MIN_HOURS : COORDINATION_TTL_MIN_HOURS;
	const max = request ? REQUEST_TTL_MAX_HOURS : COORDINATION_TTL_MAX_HOURS;
	const fallback = request
		? REQUEST_TTL_DEFAULT_HOURS
		: COORDINATION_TTL_DEFAULT_HOURS;
	const numeric = jsonRead(db, sql`pp.definition`, field, "number");
	return sql`${coreStore(db) === "postgres" ? sql`least` : sql`min`}(${max}, ${coreStore(db) === "postgres" ? sql`greatest` : sql`max`}(${min}, round(coalesce(
		(SELECT ${numeric} FROM ${policyPacks} pp WHERE pp.organization_id = ${workInteractions.orgId} AND pp.status = 'active' ORDER BY pp.version DESC LIMIT 1),
		(SELECT ${numeric} FROM ${policyPacks} pp WHERE pp.organization_id IS NULL AND pp.scope = 'system' AND pp.slug = 'system-default' AND pp.status = 'active' AND pp.published_at IS NOT NULL ORDER BY pp.version DESC LIMIT 1),
		${fallback}))))`;
}

const OBSOLETE_REQUEST_REASONS = {
	request_unanswered:
		"Nobody answered within the organization's request window.",
	original_request_closed: "Its original request is no longer open.",
	expiry_passed: "Its expiry date passed.",
	coordination_stale:
		"It was a status update that nobody refreshed within the organization's coordination window.",
	work_closed: "Its Work is completed or cancelled.",
	triage_unavailable:
		"Turn triage was unavailable; retained on the agent's Work.",
	proposal_unanswered: "The proposal received no response for fourteen days.",
} as const;
type ObsoleteRequestCause = keyof typeof OBSOLETE_REQUEST_REASONS;

function staleLaneReminder(db: DbQueryClient, now: string) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return sql`(${interactionJsonType(db, workInteractions.metadata, ["laneNudge"])} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} 'object' AND NOT EXISTS (
		SELECT 1 FROM work_interactions original
		WHERE original.org_id=${workInteractions.orgId}
		AND original.id=${jsonRead(db, workInteractions.metadata, ["laneNudge", "requestId"])}
		AND original.target_type=${workInteractions.targetType} AND original.target_id=${workInteractions.targetId}
		AND original.status='open' AND (original.expires_at IS NULL OR original.expires_at>${now})
	))`;
}

/** Effects and owner-only topics remain human decisions, including malformed declarations. */
function protectedExpiryRequest(row: WorkInteraction) {
	const m = row.metadata;
	const text = `${row.subject}\n${row.prompt}`;
	const d = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	const classId = String(
		(m.decisionDeck as Record<string, JsonValue> | undefined)?.classId ?? "",
	);
	return (
		Boolean(m.protected) ||
		m.schema === "tedix.outbound.v1" ||
		m.approvalOperation !== undefined ||
		Boolean(m.localImport) ||
		["high", "critical"].includes(String(m.riskLevel)) ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0)) ||
		(m.decisionDeck !== undefined &&
			(!d.success ||
				d.data.protectedEffects.length > 0 ||
				["approval", "outbound"].includes(d.data.kind))) ||
		matchesDeckClass(classId, DEFAULT_DECK_ROUTING.criticalClasses) ||
		DEFAULT_DECK_ROUTING.criticalQuestionPatterns.some((pattern) =>
			new RegExp(pattern, "i").test(text),
		) ||
		humanReservedActionClasses(text).length > 0 ||
		humanOnlyAskReasons(row.subject).length > 0 ||
		credentialCard(text, m)
	);
}

const EXPIRY_SCAN = "interaction-expiry:v1";
const EXPIRY_RECEIPT = "interaction.expiry.run";

/** Receipts are tenant scoped audit records (30-day retention); restore is bounded to seven days. */
export async function listInteractionExpiryReceipts(
	db: DbQueryClient,
	orgId: string,
	limit = 10,
) {
	return readInteractionExpiryReceipts(
		db,
		orgId,
		Math.min(100, Math.max(1, limit)),
	);
}

async function readInteractionExpiryReceipts(
	db: DbQueryClient,
	orgId: string,
	limit: number,
	receiptId?: string,
) {
	const read = async (store: DbQueryClient) => {
		const auditEvents = auditReadTable(store);
		return store
			.select(auditReadColumns(store))
			.from(auditEvents)
			.where(
				and(
					eq(auditEvents.organizationId, orgId),
					eq(auditEvents.action, EXPIRY_RECEIPT),
					receiptId ? eq(auditEvents.id, receiptId) : undefined,
				),
			)
			.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
			.limit(limit);
	};
	const pages = await readAuditStores(db, read);
	return pages
		? mergeLogStoreRows(pages, { compare: compareTimestampId("desc"), limit })
		: read(db);
}

/**
 * Round-robin organizations and keyset pages within each organization. All lifecycle
 * writes, exact-id receipts and cursor advances commit in one D1 batch. The global
 * checkpoint CAS fences overlapping fires; every statement also checks that fence.
 * `limit` budgets ALL row writes, including receipts, notes and checkpoints.
 * Each organization's first visit is dry-run; only a later fire may enforce.
 */
export async function sweepObsoleteWorkInteractions(
	db: DbQueryClient,
	p: { now: string; limit: number; dryRun?: boolean },
) {
	const workItems = coreTable(db, d1WorkItems);
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const auditEvents = auditWriteTable(db);
	const platformCronCheckpoints = coreTable(db, d1PlatformCronCheckpoints);
	const organizations = coreTable(db, d1Organizations);
	const budget = Math.min(100, Math.max(0, Math.floor(p.limit)));
	const empty = {
		observed: 0,
		expired: 0,
		candidates: 0,
		writes: 0,
		dryRun: 0,
	};
	if (!Number.isFinite(budget) || budget < 3) return empty;
	const [previous] = await db
		.select()
		.from(platformCronCheckpoints)
		.where(eq(platformCronCheckpoints.scheduleId, EXPIRY_SCAN))
		.limit(1);
	if (previous && previous.through >= p.now) return empty;
	const runId = crypto.randomUUID();
	const gate = sql`EXISTS (SELECT 1 FROM ${platformCronCheckpoints} WHERE ${platformCronCheckpoints.scheduleId}=${EXPIRY_SCAN} AND ${platformCronCheckpoints.through}=${p.now} AND ${jsonRead(db, platformCronCheckpoints.cursor, ["tediId"])}=${runId})`;
	const orgs = await db
		.select({ id: organizations.id })
		.from(organizations)
		.where(
			exists(
				db
					.select({ id: workInteractions.id })
					.from(workInteractions)
					.where(
						and(
							eq(workInteractions.orgId, organizations.id),
							eq(workInteractions.status, "open"),
						),
					),
			),
		)
		.orderBy(
			sql`CASE WHEN ${organizations.id}>${previous?.cursor?.key ?? ""} THEN 0 ELSE 1 END`,
			asc(organizations.id),
		)
		.limit(10);
	if (!orgs.length) return empty;
	const cursors = new Map(
		(
			await db
				.select()
				.from(platformCronCheckpoints)
				.where(
					// bound-params: the organization query above selects at most ten IDs.
					anyIds(
						db,
						platformCronCheckpoints.scheduleId,
						orgs.map((org) => `${EXPIRY_SCAN}:${org.id}`),
					),
				)
		).map((row) => [row.scheduleId, row]),
	);
	const statements = [];
	let writes = 1,
		observed = 0,
		candidates = 0,
		dryRuns = 0;
	let lastOrg = previous?.cursor?.key ?? "";
	const fences: string[] = [];
	const unanswered = sql`NOT EXISTS (SELECT 1 FROM ${workInteractionResponses} WHERE ${workInteractionResponses.orgId}=${workInteractions.orgId} AND ${workInteractionResponses.interactionId}=${workInteractions.id})`;
	const passedExpiry = sql`(${workInteractions.expiresAt} IS NOT NULL AND ${workInteractions.expiresAt}<=${p.now})`;
	const staleCoordination = sql`(${workInteractions.kind}='coordination' AND ${workInteractions.targetType}='user' AND ${workInteractions.expiresAt} IS NULL AND ${interactionDay(db, sql`coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "refreshedAt"])}, ${jsonRead(db, workInteractions.metadata, ["refreshedAt"])}, ${workInteractions.createdAt})`)} <= ${interactionDay(db, sql`${p.now}`)} - ${interactionTtlHoursSql(db)} / 24.0)`;
	const staleAsk = sql`(${workInteractions.kind} IN ('question','input','handoff') AND ${workInteractions.targetType}='user' AND ${workInteractions.source} ${coreStore(db) === "postgres" ? sql`IS DISTINCT FROM` : sql`IS NOT`} 'lane-dispatch-blocker' AND ${workInteractions.expiresAt} IS NULL AND ${interactionDay(db, workInteractions.createdAt)} <= ${interactionDay(db, sql`${p.now}`)} - ${interactionTtlHoursSql(db, true)} / 24.0)`;
	const terminalWork = sql`(${workInteractions.kind} IN ('question','input','handoff') AND EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${workInteractions.orgId} AND ${workItems.id}=${workInteractions.workItemId} AND ${workItems.disposition} IN ('completed','cancelled')))`;
	const triageUnavailable = sql`(${jsonRead(db, workInteractions.metadata, ["schema"])}='tedix.decision-capture.v1' AND ${jsonRead(db, workInteractions.metadata, ["triage", "status"])} ${coreStore(db) === "postgres" ? sql`IS DISTINCT FROM` : sql`IS NOT`} 'ok')`;
	const legacyProposal = sql`(${jsonRead(db, workInteractions.metadata, ["schema"])}='tedix.work-proposal.v1' AND ${workInteractions.expiresAt} IS NULL AND ${interactionDay(db, workInteractions.createdAt)}<=${interactionDay(db, sql`${p.now}`)}-14)`;
	const obsolete = sql`(${staleLaneReminder(db, p.now)} OR ${passedExpiry} OR ${staleCoordination} OR ${staleAsk} OR ${terminalWork} OR ${triageUnavailable} OR ${legacyProposal})`;
	for (const org of orgs) {
		if (writes + 2 > budget) break;
		const checkpointId = `${EXPIRY_SCAN}:${org.id}`;
		const cursor = cursors.get(checkpointId);
		const dryRun = p.dryRun !== false && (!cursor || p.dryRun === true);
		// Do not rotate past an organization without enough budget to serve it.
		if (!dryRun && writes + 4 > budget) break;
		const rows = await db
			.select({
				...interactionColumns(db),
				cause: sql<ObsoleteRequestCause>`CASE
                    WHEN ${staleLaneReminder(db, p.now)} THEN 'original_request_closed'
                    WHEN ${passedExpiry} THEN 'expiry_passed'
                    WHEN ${triageUnavailable} THEN 'triage_unavailable'
                    WHEN ${terminalWork} THEN 'work_closed'
                    WHEN ${staleCoordination} THEN 'coordination_stale'
                    WHEN ${staleAsk} THEN 'request_unanswered'
                    ELSE 'proposal_unanswered' END`.as("obsolete_cause"),
			})
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, org.id),
					eq(workInteractions.status, "open"),
					unanswered,
					obsolete,
				),
			)
			.orderBy(
				sql`CASE WHEN (${workInteractions.createdAt},${workInteractions.id})>(${cursor?.cursor?.changedAt ?? ""},${cursor?.cursor?.key ?? ""}) THEN 0 ELSE 1 END`,
				asc(workInteractions.createdAt),
				asc(workInteractions.id),
			)
			.limit(100);
		const fence = `${runId}:${org.id}`;
		fences.push(fence);
		const ids: string[] = [];
		let last = cursor?.cursor ?? null;
		writes += 2;
		for (const row of rows) {
			const note =
				row.workItemId && row.metadata.schema !== "tedix.decision-capture.v1";
			const expiresRunQuestion =
				row.workItemId &&
				row.metadata.source === "work-run-block" &&
				row.kind === "question" &&
				row.cause === "expiry_passed";
			const cost = 1 + (note ? 1 : 0) + (expiresRunQuestion ? 1 : 0);
			if (!dryRun && writes + cost > budget) break;
			observed++;
			last = { changedAt: row.createdAt, key: row.id, tediId: "" };
			if (
				protectedExpiryRequest(row) ||
				row.dueAt !== null ||
				Object.entries(row.metadata).some(
					([key, value]) =>
						value != null &&
						["due", "dueat", "duedate", "deadline"].includes(
							key.replace(/[\s_-]/g, "").toLowerCase(),
						),
				) ||
				cardScheduleDates(row).some(
					(date) => Date.parse(date) > Date.parse(p.now),
				) ||
				(typeof (
					row.metadata.followThrough as Record<string, JsonValue> | undefined
				)?.snoozedUntil === "string" &&
					String(
						(row.metadata.followThrough as Record<string, JsonValue>)
							.snoozedUntil,
					) > p.now)
			)
				continue;
			ids.push(row.id);
			candidates++;
			if (dryRun) continue;
			writes += cost;
			statements.push(
				db
					.update(workInteractions)
					.set({
						status: "expired",
						expiredAt: p.now,
						resolutionFence: fence,
						version: sql`${workInteractions.version}+1`,
					})
					.where(
						and(
							gate,
							eq(workInteractions.orgId, row.orgId),
							eq(workInteractions.id, row.id),
							eq(workInteractions.version, row.version),
							eq(workInteractions.status, "open"),
							unanswered,
							coreStore(db) === "postgres"
								? sql`${workInteractions.metadata}=${jsonParameter(db, row.metadata)}`
								: sql`json(${workInteractions.metadata})=json(${JSON.stringify(row.metadata)})`,
							obsolete,
						),
					),
			);
			if (expiresRunQuestion && row.workItemId) {
				const review = await buildExpiredRunQuestionReview(db, {
					orgId: org.id,
					workItemId: row.workItemId,
					interactionId: row.id,
					at: p.now,
					fence: sql`EXISTS (SELECT 1 FROM ${workInteractions} expired
						WHERE expired.org_id = ${org.id} AND expired.id = ${row.id}
							AND expired.status = 'expired' AND expired.resolution_fence = ${fence})`,
				});
				if (review) statements.push(review.statement);
			}
			if (note)
				statements.push(
					db.insert(workItemComments).select(
						db
							.select({
								id: sql<string>`${crypto.randomUUID()}`.as("id"),
								workItemId: sql<string>`${row.workItemId}`.as("workItemId"),
								orgId: sql<string>`${org.id}`.as("orgId"),
								authorType: sql<string>`'system'`.as("authorType"),
								authorId: sql<string>`'tedix'`.as("authorId"),
								body: sql<string>`${`Closed obsolete request: ${row.subject}. ${OBSOLETE_REQUEST_REASONS[row.cause]}`}`.as(
									"body",
								),
								metadata:
									sql<string>`${jsonParameter(db, { source: "interaction-expiry", requestId: row.id, cause: row.cause, runId })}`.as(
										"metadata",
									),
								createdAt: sql<string>`${p.now}`.as("createdAt"),
							})
							.from(workInteractions)
							.where(
								and(
									gate,
									eq(workInteractions.orgId, org.id),
									eq(workInteractions.id, row.id),
									eq(workInteractions.resolutionFence, fence),
								),
							),
					),
				);
		}
		if (dryRun) dryRuns++;
		const metadata = {
			runId,
			mode: dryRun ? "dry_run" : "enforce",
			candidateIds: ids,
			fence,
			at: p.now,
		};
		statements.push(
			db.insert(auditEvents).select(
				db
					.select({
						id: sql<string>`${fence}`.as("id"),
						organizationId: sql<string>`${org.id}`.as("organizationId"),
						actorId: sql<string>`'interaction-expiry'`.as("actorId"),
						actorType: sql<string>`'service'`.as("actorType"),
						action: sql<string>`${EXPIRY_RECEIPT}`.as("action"),
						resourceType: sql<string>`'work_interaction'`.as("resourceType"),
						resourceId: sql<string>`${runId}`.as("resourceId"),
						metadata:
							// Drive exact-ID probes from this bounded page, rather than
							// scanning all of the organization's expired request history.
							sql`${coreStore(db) === "postgres" ? sql`jsonb_set(${jsonParameter(db, metadata)}, '{expiredIds}', (SELECT coalesce(jsonb_agg(expired.id), '[]'::jsonb) FROM work_interactions expired WHERE ${anyIds(db, sql`expired.id`, ids)} AND expired.org_id=${org.id} AND expired.resolution_fence=${fence} AND expired.status='expired'))` : sql`json_set(${JSON.stringify(metadata)},'$.expiredIds',json((SELECT json_group_array(expired.id) FROM json_each(${JSON.stringify(ids)}) candidates CROSS JOIN work_interactions expired ON expired.id=candidates.value WHERE expired.org_id=${org.id} AND expired.resolution_fence=${fence} AND expired.status='expired')))`}`.as(
								"metadata",
							),
						timestamp: sql<number>`${interactionAuditTime(db, p.now)}`.as(
							"timestamp",
						),
					})
					.from(platformCronCheckpoints)
					.where(
						and(eq(platformCronCheckpoints.scheduleId, EXPIRY_SCAN), gate),
					),
			),
		);
		statements.push(
			db
				.insert(platformCronCheckpoints)
				.select(
					db
						.select({
							scheduleId: sql<string>`${checkpointId}`.as("scheduleId"),
							through: sql<string>`${p.now}`.as("through"),
							cursor: sql<
								string | null
							>`${dryRun ? null : JSON.stringify(last)}`.as("cursor"),
						})
						.from(platformCronCheckpoints)
						.where(
							and(eq(platformCronCheckpoints.scheduleId, EXPIRY_SCAN), gate),
						),
				)
				.onConflictDoUpdate({
					target: platformCronCheckpoints.scheduleId,
					set: { through: p.now, cursor: dryRun ? null : last },
					setWhere: gate,
				}),
		);
		lastOrg = org.id;
	}
	const claim = db
		.insert(platformCronCheckpoints)
		.values({
			scheduleId: EXPIRY_SCAN,
			through: p.now,
			cursor: { changedAt: p.now, key: lastOrg, tediId: runId },
		})
		.onConflictDoUpdate({
			target: platformCronCheckpoints.scheduleId,
			set: {
				through: p.now,
				cursor: { changedAt: p.now, key: lastOrg, tediId: runId },
			},
			setWhere: previous
				? eq(platformCronCheckpoints.through, previous.through)
				: sql`FALSE`,
		})
		.returning({ id: platformCronCheckpoints.scheduleId });
	const [claimed] = await db.batch([claim, ...statements]);
	if (!claimed.length) return empty;
	const readReceipts = async (store: DbQueryClient) => {
		const table = auditReadTable(store);
		return store
			.select({ id: table.id, metadata: table.metadata })
			.from(table)
			.where(anyIds(store, table.id, fences));
	};
	const pages = await readAuditStores(db, readReceipts);
	const receipts = pages ? mergeLogStoreRows(pages) : await readReceipts(db);
	return {
		observed,
		candidates,
		expired: receipts.reduce(
			(n, r) =>
				n +
				(Array.isArray(r.metadata?.expiredIds)
					? r.metadata.expiredIds.length
					: 0),
			0,
		),
		writes,
		dryRun: dryRuns,
	};
}

/** Restore one receipted expiry as a new request; terminal history is immutable. */
export async function restoreExpiredWorkInteraction(
	db: DbQueryClient,
	p: {
		id?: string;
		orgId: string;
		interactionId: string;
		receiptId: string;
		expectedVersion: number;
		actor: InteractionActor;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	await validateActor(db, p.orgId, p.actor);
	if (p.actor.type !== "user")
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Only the addressed person can restore an expired request",
		);
	const [receipt] = await readInteractionExpiryReceipts(
		db,
		p.orgId,
		1,
		p.receiptId,
	);
	const ids = receipt?.metadata?.expiredIds;
	if (
		!receipt ||
		!Array.isArray(ids) ||
		!ids.includes(p.interactionId) ||
		Date.parse(p.now) - receipt.timestamp.getTime() > 7 * 86400000 ||
		Date.parse(p.now) < receipt.timestamp.getTime()
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Restore requires a matching expiry receipt no older than seven days",
		);
	const row = await getWorkInteraction(db, {
		orgId: p.orgId,
		interactionId: p.interactionId,
	});
	if (
		!row ||
		row.targetType !== "user" ||
		row.targetId !== p.actor.id ||
		row.status !== "expired" ||
		row.version !== p.expectedVersion ||
		row.resolutionFence !== receipt.metadata?.fence
	)
		throw new WorkControlError(
			"CONFLICT",
			"Expired request changed or belongs to another recipient",
		);
	const work = row.workItemId
		? await requireWorkItem(db, p.orgId, row.workItemId)
		: null;
	if (work && ["completed", "cancelled"].includes(work.disposition))
		throw new WorkControlError("NOT_ELIGIBLE", "Restore requires active Work");
	const metadata: Record<string, JsonValue> = {
		...row.metadata,
		restoredFrom: { id: row.id, receiptId: p.receiptId },
		refreshedAt: p.now,
	};
	// A restored FYI gets a fresh window rather than inheriting its old refresh clock.
	if (
		metadata.notification &&
		typeof metadata.notification === "object" &&
		!Array.isArray(metadata.notification)
	)
		metadata.notification = { ...metadata.notification, refreshedAt: p.now };
	const id = p.id ?? crypto.randomUUID();
	const [restored] = await db
		.insert(workInteractions)
		.select(
			db
				.select({
					orgId: workInteractions.orgId,
					workItemId: workInteractions.workItemId,
					caseId: workInteractions.caseId,
					projectId: workInteractions.projectId,
					kind: workInteractions.kind,
					subject: workInteractions.subject,
					prompt: workInteractions.prompt,
					creatorType: sql<string>`'user'`.as("creatorType"),
					creatorId: sql<string>`${p.actor.id}`.as("creatorId"),
					targetType: workInteractions.targetType,
					targetId: workInteractions.targetId,
					dueAt: workInteractions.dueAt,
					createdAt: sql<string>`${p.now}`.as("createdAt"),
					metadata: sql<string>`${jsonParameter(db, metadata)}`.as("metadata"),
					id: sql<string>`${id}`.as("id"),
					status: sql<string>`'open'`.as("status"),
					version: sql<number>`1`.as("version"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						eq(workInteractions.status, "expired"),
						eq(workInteractions.resolutionFence, row.resolutionFence!),
						sql`NOT EXISTS (SELECT 1 FROM work_interaction_responses WHERE org_id=${p.orgId} AND interaction_id=${p.interactionId})`,
						sql`NOT EXISTS (SELECT 1 FROM work_interactions successor WHERE successor.org_id=${p.orgId} AND ${jsonRead(db, sql`successor.metadata`, ["restoredFrom", "id"])}=${p.interactionId} AND ${jsonRead(db, sql`successor.metadata`, ["restoredFrom", "receiptId"])}=${p.receiptId})`,
						sql`NOT EXISTS (SELECT 1 FROM work_items source WHERE source.org_id=${p.orgId} AND source.id=${row.workItemId} AND source.disposition IN ('completed','cancelled'))`,
					),
				),
		)
		.onConflictDoNothing()
		.returning({ id: workInteractions.id });
	return restored ?? null;
}

/**
 * What the organization store compares before it adopts shared changes: the
 * request row, its response count, and its receipt count and latest change.
 */
export async function readWorkInteractionSyncHead(
	db: DbQueryClient,
	orgId: string,
	interactionId: string,
): Promise<InteractionSyncHead | null> {
	const requests = coreTable(db, d1WorkInteractions);
	const responses = coreTable(db, d1WorkInteractionResponses);
	const deliveries = coreTable(db, d1WorkInteractionDeliveries);
	const [parents, responseTotals, latest, deliveryTotals] = await db.batch([
		db
			.select(interactionColumns(db))
			.from(requests)
			.where(and(eq(requests.orgId, orgId), eq(requests.id, interactionId)))
			.limit(1),
		db
			.select({ responseCount: sql<number>`count(*)`.as("response_count") })
			.from(responses)
			.where(
				and(
					eq(responses.orgId, orgId),
					eq(responses.interactionId, interactionId),
				),
			),
		db
			.select({ latestResponseId: responses.id })
			.from(responses)
			.where(
				and(
					eq(responses.orgId, orgId),
					eq(responses.interactionId, interactionId),
				),
			)
			.orderBy(desc(responses.resolvedRequestVersion))
			.limit(1),
		db
			.select({
				deliveryCount: sql<number>`count(*)`.as("delivery_count"),
				deliveryUpdatedAt: sql<string | null>`max(${deliveries.updatedAt})`.as(
					"delivery_updated_at",
				),
			})
			.from(deliveries)
			.where(
				and(
					eq(deliveries.orgId, orgId),
					eq(deliveries.interactionId, interactionId),
				),
			),
	]);
	const interaction = parents[0];
	if (!interaction) return null;
	return {
		interaction,
		responseCount: Number(responseTotals[0]?.responseCount ?? 0),
		latestResponseId: latest[0]?.latestResponseId ?? null,
		deliveryCount: Number(deliveryTotals[0]?.deliveryCount ?? 0),
		deliveryUpdatedAt: deliveryTotals[0]?.deliveryUpdatedAt ?? null,
	};
}

/** One page of shared responses after a request version, oldest first. */
export async function listWorkInteractionResponsesByVersion(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		afterVersion: number;
		throughVersion: number;
		limit: number;
	},
): Promise<WorkInteractionResponse[]> {
	const responses = coreTable(db, d1WorkInteractionResponses);
	return db
		.select()
		.from(responses)
		.where(
			and(
				eq(responses.orgId, p.orgId),
				eq(responses.interactionId, p.interactionId),
				sql`${responses.resolvedRequestVersion} > ${p.afterVersion}`,
				sql`${responses.resolvedRequestVersion} <= ${p.throughVersion}`,
			),
		)
		.orderBy(asc(responses.resolvedRequestVersion))
		.limit(p.limit);
}

/** One page of shared receipts for a request, by response ID. */
export async function listWorkInteractionDeliveriesPage(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		afterResponseId: string;
		limit: number;
	},
): Promise<WorkInteractionDeliveryRow[]> {
	const deliveries = coreTable(db, d1WorkInteractionDeliveries);
	return db
		.select()
		.from(deliveries)
		.where(
			and(
				eq(deliveries.orgId, p.orgId),
				eq(deliveries.interactionId, p.interactionId),
				sql`${deliveries.responseId} > ${p.afterResponseId}`,
			),
		)
		.orderBy(asc(deliveries.responseId))
		.limit(p.limit);
}

/** The shared response and its receipt; either may be missing. */
export async function readWorkInteractionResponseReceipt(
	db: DbQueryClient,
	orgId: string,
	responseId: string,
) {
	const responses = coreTable(db, d1WorkInteractionResponses);
	const deliveries = coreTable(db, d1WorkInteractionDeliveries);
	const [found, receipts] = await db.batch([
		db
			.select()
			.from(responses)
			.where(and(eq(responses.orgId, orgId), eq(responses.id, responseId)))
			.limit(1),
		db
			.select()
			.from(deliveries)
			.where(
				and(eq(deliveries.orgId, orgId), eq(deliveries.responseId, responseId)),
			)
			.limit(1),
	]);
	return { response: found[0] ?? null, delivery: receipts[0] ?? null };
}

/**
 * Publish an organization-store response to the shared store. It reuses the
 * shared insert's version and actor guards, and that insert writes the
 * receipt in the same batch. Returns only once both rows exist.
 */
export async function mirrorCoordinationResponse(
	db: DbQueryClient,
	orgId: string,
	response: WorkInteractionResponse,
) {
	if (
		response.orgId !== orgId ||
		response.responderType !== "user" ||
		response.responseKind !== "coordination_update" ||
		stableStringify(response.metadata) !== stableStringify({ delivery: "none" })
	)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Invalid pilot response mirror",
		);
	const prior = await readWorkInteractionResponseReceipt(
		db,
		orgId,
		response.id,
	);
	if (prior.response) {
		if (!sameCoordinationResponse(prior.response, response))
			throw new WorkControlError(
				"CONFLICT",
				"Response ID was already used for a different update",
			);
		if (prior.delivery) return;
		// A response from before receipts shared its batch.
		await db
			.insert(coreTable(db, d1WorkInteractionDeliveries))
			.values({
				orgId,
				interactionId: response.interactionId,
				responseId: response.id,
				deliveredAt: response.respondedAt,
				updatedAt: response.respondedAt,
			})
			.onConflictDoNothing();
	} else {
		await respondToWorkInteraction(db, {
			id: response.id,
			orgId,
			interactionId: response.interactionId,
			expectedVersion: response.resolvedRequestVersion - 1,
			resolutionFence: response.resolutionFence,
			responder: { type: "user", id: response.responderId },
			responseKind: "coordination_update",
			body: response.body,
			resolvesRequest: response.resolvesRequest,
			metadata: response.metadata,
			now: response.respondedAt,
		});
	}
	const published = await readWorkInteractionResponseReceipt(
		db,
		orgId,
		response.id,
	);
	if (!published.response || !published.delivery)
		throw new Error("Interaction response receipt was not saved");
}

export async function getWorkInteraction(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return (
		(
			await db
				.select(interactionColumns(db))
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

/** Canonical state only, including cards that no longer appear in the open inbox. */
export function listWorkInteractionRecipientStates(
	db: DbQueryClient,
	params: { orgId: string; recipientUserId: string; interactionIds: string[] },
) {
	const requests = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: requests.id,
			status: requests.status,
			version: requests.version,
			expiresAt: requests.expiresAt,
		})
		.from(requests)
		.where(
			and(
				eq(requests.orgId, params.orgId),
				eq(requests.targetType, "user"),
				eq(requests.targetId, params.recipientUserId),
				// D1 uses that cardinality to seek exact IDs rather than scan the recipient's history.
				coreStore(db) === "postgres"
					? anyIds(db, requests.id, params.interactionIds)
					: // bound-params: the owner designation permits at most ten IDs.
						inArray(requests.id, params.interactionIds),
			),
		);
}
export async function listWorkInteractionResponses(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		limit?: number;
		afterRespondedAt?: string;
		afterId?: string;
	},
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	return db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.interactionId, p.interactionId),
				p.afterRespondedAt
					? sql`(${workInteractionResponses.respondedAt}>${p.afterRespondedAt} OR (${workInteractionResponses.respondedAt}=${p.afterRespondedAt} AND ${workInteractionResponses.id}>${p.afterId ?? ""}))`
					: undefined,
			),
		)
		.orderBy(workInteractionResponses.respondedAt, workInteractionResponses.id)
		.limit(Math.min(p.limit ?? 100, 500));
}
/** Snoozing changes only follow-through display state, never the answer or version. */
export async function snoozeWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		actor: InteractionActor;
		until: string;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	await validateActor(db, p.orgId, p.actor);
	if (p.actor.type !== "user")
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the addressed person can snooze a card",
		);
	if (
		!Number.isFinite(Date.parse(p.until)) ||
		Date.parse(p.until) <= Date.parse(p.now)
	)
		throw new WorkControlError("NOT_ELIGIBLE", "Choose a future wake time");
	const [row] = await db
		.update(workInteractions)
		.set({
			metadata: jsonWrite(
				db,
				workInteractions.metadata,
				["followThrough", "snoozedUntil"],
				new Date(p.until).toISOString(),
			),
		})
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.id, p.interactionId),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, p.actor.id),
				eq(workInteractions.version, p.expectedVersion),
				eq(workInteractions.status, "open"),
				or(
					isNull(workInteractions.expiresAt),
					sql`${workInteractions.expiresAt}>${p.now}`,
				),
			),
		)
		.returning(interactionColumns(db));
	if (!row)
		throw new WorkControlError(
			"CONFLICT",
			"The card changed or is not addressed to you",
		);
	return row;
}

/** The latest visible request for a person on a Work card. */
export async function readWorkChatQuestion(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		privateUserId: string | null;
		now: string;
	},
) {
	const interactions = coreTable(db, d1WorkInteractions);
	const [request] = await db
		.select({
			id: interactions.id,
			prompt: sql<
				string | null
			>`case when ${interactions.targetId} = ${input.privateUserId}
			then ${interactions.prompt} else null end`.as("chat_question"),
		})
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, input.orgId),
				eq(interactions.workItemId, input.workItemId),
				eq(interactions.targetType, "user"),
				eq(interactions.status, "open"),
				or(
					isNull(interactions.expiresAt),
					gt(interactions.expiresAt, input.now),
				),
				sql`coalesce(${jsonRead(db, interactions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed')`,
			),
		)
		.orderBy(desc(interactions.createdAt), desc(interactions.id))
		.limit(1);
	return request ?? null;
}

export type WorkInteractionUrgency = "now" | "later";
export async function listWorkInteractionInbox(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionIds?: string[];
		subjectSearch?: string;
		/** Organization audits must not select private captured session content. */
		excludeSessionCapture?: boolean;
		states?: Array<"open" | "resolved" | "cancelled" | "expired">;
		kinds?: WorkInteractionKind[];
		decisionKind?: "approval";
		workItemId?: string;
		projectId?: string;
		creatorType?: InteractionActor["type"];
		creatorId?: string;
		targetType?: WorkInteractionTargetType | null;
		targetId?: string | null;
		/** Also list requests addressed to this principal (the target user's lead agent). */
		alsoTarget?: { type: WorkInteractionTargetType; id: string };
		/**
		 * Triage urgency recorded at create time in `metadata.triage.urgency`.
		 * "later" also covers every interaction without triage, and every one
		 * whose stored attention is `fyi` (it asks nothing of the user), so the
		 * two values partition the inbox exactly.
		 */
		urgency?: WorkInteractionUrgency;
		cursor?: { at: string; id: string };
		limit?: number;
		observedAt: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	const workInteractionDeliveries = coreTable(db, d1WorkInteractionDeliveries);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const {
		source: _source,
		delegatedOwnerId: _delegatedOwnerId,
		...requestColumns
	} = prefixedColumns(workInteractions, "work_interaction");
	const effective = sql<
		"open" | "resolved" | "cancelled" | "expired"
	>`CASE WHEN ${workInteractions.status}='open' AND ${workInteractions.expiresAt} IS NOT NULL AND ${workInteractions.expiresAt}<=${p.observedAt} THEN 'expired' ELSE ${workInteractions.status} END`;
	const limit = Math.min(p.limit ?? 50, 200);
	const urgency = sql`CASE WHEN ${jsonRead(db, workInteractions.metadata, ["notification", "state"])}='immediate' THEN 'now' WHEN ${workInteractionAttention.kind}='fyi' THEN 'later' ELSE COALESCE(${jsonRead(db, workInteractions.metadata, ["triage", "urgency"])},'later') END`;
	const resolution = alias(workInteractionResponses, "resolution");
	// Select the page before evaluating related decision history for each result.
	const inboxPage = db.$with("work_interaction_inbox_page").as(
		db
			.select({ id: workInteractions.id })
			.from(workInteractions)
			.leftJoin(
				workItems,
				and(
					eq(workItems.orgId, workInteractions.orgId),
					eq(workItems.id, workInteractions.workItemId),
				),
			)
			.leftJoin(
				workInteractionAttention,
				and(
					eq(workInteractionAttention.orgId, workInteractions.orgId),
					eq(workInteractionAttention.interactionId, workInteractions.id),
				),
			)
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					p.interactionIds
						? anyIds(db, workInteractions.id, p.interactionIds)
						: undefined,
					// Review deadlines belong to the Work's executor. Keep old reminders in audit history.
					p.targetType === "user"
						? sql`NOT (
							${isReviewWork(db)}
							AND ${workInteractions.creatorType} = 'system'
							AND COALESCE(${workInteractions.source}, '') = 'deadline-decisions'
						)`
						: undefined,
					p.excludeSessionCapture
						? sql`${jsonRead(db, workInteractions.metadata, ["schema"])} ${coreStore(db) === "postgres" ? sql`IS DISTINCT FROM` : sql`IS NOT`} 'tedix.decision-capture.v1'`
						: undefined,
					sql`(${workInteractions.status}<>'open' OR NOT ${staleLaneReminder(db, p.observedAt)})`,
					sql`(${workInteractions.status}<>'open' OR ${workInteractions.id} NOT IN (
						SELECT ${jsonRead(db, sql`review.metadata`, ["replacesDecisionId"])} FROM work_interactions review
						WHERE review.org_id=${p.orgId}
						AND ${jsonRead(db, sql`review.metadata`, ["replacesDecisionId"])} IS NOT NULL
						AND ${jsonRead(db, sql`review.metadata`, ["decisionDeck", "classId"])}='decision-facts-changed'
						AND review.kind='question' AND review.creator_type='system' AND review.creator_id='tedix'
						AND review.status IN ('resolved','cancelled')))`,
					p.subjectSearch
						? containsText(
								db,
								sql`lower(${workInteractions.subject})`,
								p.subjectSearch.toLowerCase(),
							)
						: undefined,
					// bound-params: states is a closed four-value interaction-state enum
					p.states?.length ? inArray(effective, p.states) : undefined,
					// bound-params: kinds is a closed five-value interaction-kind enum
					p.kinds?.length ? inArray(workInteractions.kind, p.kinds) : undefined,
					p.decisionKind === "approval"
						? sql`(
					(${interactionJsonType(db, workInteractions.metadata, ["approvalOperation"])}='text'
					AND length(trim(${jsonRead(db, workInteractions.metadata, ["approvalOperation"])}))>0
					AND ${interactionJsonType(db, workInteractions.metadata, ["approvalTarget"])}='text'
					AND length(trim(${jsonRead(db, workInteractions.metadata, ["approvalTarget"])}))>0)
					OR ${jsonRead(db, workInteractions.metadata, ["decisionDeck", "kind"])}='approval'
				)`
						: undefined,
					p.workItemId
						? eq(workInteractions.workItemId, p.workItemId)
						: undefined,
					p.projectId
						? or(
								eq(workInteractions.projectId, p.projectId),
								eq(workItems.projectId, p.projectId),
							)
						: undefined,
					p.creatorType
						? eq(workInteractions.creatorType, p.creatorType)
						: undefined,
					p.creatorId ? eq(workInteractions.creatorId, p.creatorId) : undefined,
					or(
						p.alsoTarget
							? and(
									eq(workInteractions.targetType, p.alsoTarget.type),
									eq(workInteractions.targetId, p.alsoTarget.id),
								)
							: undefined,
						and(
							p.targetType
								? eq(workInteractions.targetType, p.targetType)
								: p.targetType === null
									? isNull(workInteractions.targetType)
									: undefined,
							p.targetId
								? eq(workInteractions.targetId, p.targetId)
								: p.targetId === null
									? isNull(workInteractions.targetId)
									: undefined,
							p.targetType === "user"
								? sql`coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed')`
								: undefined,
							p.targetType === "user"
								? sql`(${workInteractions.status}<>'open' OR coalesce(${jsonRead(db, workInteractions.metadata, ["followThrough", "snoozedUntil"])},'')<=${p.observedAt})`
								: undefined,
						),
					),
					p.urgency === "now"
						? sql`${urgency}='now'`
						: p.urgency === "later"
							? sql`${urgency}<>'now'`
							: undefined,
					p.cursor
						? sql`(${workInteractions.createdAt}<${p.cursor.at} OR (${workInteractions.createdAt}=${p.cursor.at} AND ${workInteractions.id}<${p.cursor.id}))`
						: undefined,
				),
			)
			.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id))
			.limit(limit + 1),
	);
	const rows = await db
		.with(inboxPage)
		.select({
			request: requestColumns,
			effectiveState: effective.as("effective_state"),
			workItem: {
				id: sql`${workItems.id}`
					.mapWith(workItems.id)
					.as("work_interaction_item_id"),
				title: sql`${workItems.title}`
					.mapWith(workItems.title)
					.as("work_interaction_item_title"),
				projectId: sql`${workItems.projectId}`
					.mapWith(workItems.projectId)
					.as("work_interaction_item_project_id"),
				disposition: sql`${workItems.disposition}`
					.mapWith(workItems.disposition)
					.as("work_interaction_item_disposition"),
			},
			responseCount:
				sql<number>`(SELECT COUNT(*) FROM work_interaction_responses response_count WHERE response_count.org_id=${workInteractions.orgId} AND response_count.interaction_id=${workInteractions.id})`.as(
					"response_count",
				),
			attentionKind: sql<
				WorkInteractionAttentionRow["kind"] | null
			>`${workInteractionAttention.kind}`.as("work_interaction_attention_kind"),
			attentionNeed: sql<string | null>`${workInteractionAttention.need}`.as(
				"work_interaction_attention_need",
			),
			resolution: {
				id: sql<string | null>`${resolution.id}`.as(
					"work_interaction_resolution_id",
				),
				responderType: sql<string | null>`${resolution.responderType}`.as(
					"work_interaction_resolution_by_type",
				),
				source: sql<
					string | null
				>`${jsonRead(db, resolution.metadata, ["source"])}`.as(
					"work_interaction_resolution_source",
				),
				sessionId: sql<
					string | null
				>`${jsonRead(db, resolution.metadata, ["sessionId"])}`.as(
					"work_interaction_resolution_session_id",
				),
				delivery: sql<
					string | null
				>`${jsonRead(db, resolution.metadata, ["delivery"])}`.as(
					"work_interaction_resolution_delivery",
				),
				deliveredAt: sql<
					string | null
				>`${workInteractionDeliveries.deliveredAt}`.as(
					"work_interaction_delivered_at",
				),
				deliveredVia: sql<
					string | null
				>`${workInteractionDeliveries.deliveredVia}`.as(
					"work_interaction_delivered_via",
				),
				acknowledgedAt: sql<
					string | null
				>`${workInteractionDeliveries.acknowledgedAt}`.as(
					"work_interaction_acknowledged_at",
				),
				handoffTo: sql<
					string | null
				>`${workInteractionDeliveries.handoffTo}`.as(
					"work_interaction_handoff_to",
				),
			},
		})
		.from(workInteractions)
		.innerJoin(inboxPage, eq(inboxPage.id, workInteractions.id))
		.leftJoin(
			workItems,
			and(
				eq(workItems.orgId, workInteractions.orgId),
				eq(workItems.id, workInteractions.workItemId),
			),
		)
		.leftJoin(
			workInteractionAttention,
			and(
				eq(workInteractionAttention.orgId, workInteractions.orgId),
				eq(workInteractionAttention.interactionId, workInteractions.id),
			),
		)
		// At most one response resolves a request (the resolution trigger).
		.leftJoin(
			resolution,
			and(
				eq(resolution.orgId, workInteractions.orgId),
				eq(resolution.interactionId, workInteractions.id),
				eq(resolution.resolvesRequest, true),
			),
		)
		.leftJoin(
			workInteractionDeliveries,
			and(
				eq(workInteractionDeliveries.orgId, resolution.orgId),
				eq(workInteractionDeliveries.responseId, resolution.id),
			),
		)
		.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id));
	const hasMore = rows.length > limit;
	const data = rows.slice(0, limit);
	const last = data.at(-1);
	return {
		data,
		hasMore,
		nextCursor:
			hasMore && last
				? { at: last.request.createdAt, id: last.request.id }
				: null,
		observedAt: p.observedAt,
	};
}

function buildLastRelatedDecisionsStatement(
	db: DbQueryClient,
	orgId: string,
	interactionIds: readonly string[],
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractionDecisionHistory = coreTable(
		db,
		d1WorkInteractionDecisionHistory,
	);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const prior = alias(workInteractions, "p");
	const answer = alias(workInteractionResponses, "a");
	const sources = (metadata: SQLWrapper) =>
		coreStore(db) === "postgres"
			? sql`coalesce(nullif(${jsonRead(db, metadata, ["decisionSources"], "json")}, 'null'::jsonb), ${jsonRead(db, metadata, ["decisionDeck", "sources"], "json")})`
			: sql<string | null>`coalesce(
		nullif(${metadata} -> '$.decisionSources', 'null'),
		${metadata} -> '$.decisionDeck.sources')`;
	const cards = alias(workInteractions, "c");
	const candidateAnswer = alias(workInteractionResponses, "candidate_answer");
	const history = workInteractionDecisionHistory;
	const cardSources = sources(cards.metadata);
	const sourceValue = sql`CASE WHEN s.type = 'object' THEN s.value ELSE '{}' END`;
	const keys =
		coreStore(db) === "postgres"
			? sql`(
 SELECT jsonb_build_array('work', ${cards.workItemId})::text AS relation_key WHERE ${cards.workItemId} IS NOT NULL
 UNION
 SELECT jsonb_build_array('source', s.value->>'kind', s.value->>'id', s.value->>'tediId')::text
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${cardSources})='array' THEN ${cardSources} ELSE '[]'::jsonb END) s(value)
 WHERE s.value->>'kind' IS NOT NULL AND s.value->>'id' IS NOT NULL
 ) relation_keys`
			: sql`(
		SELECT json_array('work', ${cards.workItemId}) AS relation_key
		WHERE ${cards.workItemId} IS NOT NULL
		UNION
		SELECT json_array('source', ${jsonRead(db, sourceValue, ["kind"])},
			${jsonRead(db, sourceValue, ["id"])}, ${jsonRead(db, sourceValue, ["tediId"])})
		FROM json_each(CASE WHEN json_type(${cardSources}) = 'array' THEN ${cardSources} ELSE '[]' END) s
		WHERE ${jsonRead(db, sourceValue, ["kind"])} IS NOT NULL AND ${jsonRead(db, sourceValue, ["id"])} IS NOT NULL
	) relation_keys`;
	// Seek one answer per key, then compare only those winners by answer time.
	const latestForKey = db
		.select({ id: history.responseId })
		.from(history)
		.where(
			and(
				eq(history.orgId, orgId),
				eq(history.targetType, cards.targetType),
				eq(history.targetId, cards.targetId),
				eq(history.relationKey, sql`relation_keys.relation_key`),
				sql`${history.interactionId} <> ${cards.id}`,
			),
		)
		.orderBy(desc(history.respondedAt), desc(history.responseId))
		.limit(1);
	const chosen = db
		.select({ id: candidateAnswer.id })
		.from(keys)
		.innerJoin(
			candidateAnswer,
			and(
				eq(candidateAnswer.orgId, orgId),
				eq(candidateAnswer.id, sql`(${latestForKey})`),
			),
		)
		.orderBy(desc(candidateAnswer.respondedAt), desc(candidateAnswer.id))
		.limit(1);
	return db
		.select({
			interactionId: sql<string>`${cards.id}`.as("interaction_id"),
			requestId: sql<string | null>`${prior.id}`.as("request_id"),
			subject: sql<string | null>`${prior.subject}`.as("subject"),
			body: sql<string | null>`${answer.body}`.as("body"),
			decidedAt: sql<string | null>`${answer.respondedAt}`.as("decided_at"),
		})
		.from(cards)
		.leftJoin(
			answer,
			and(eq(answer.orgId, orgId), eq(answer.id, sql`(${chosen})`)),
		)
		.leftJoin(
			prior,
			and(eq(prior.orgId, orgId), eq(prior.id, answer.interactionId)),
		)
		.where(and(eq(cards.orgId, orgId), anyIds(db, cards.id, interactionIds)))
		.limit(interactionIds.length);
}

function formatLastRelatedDecisionRows(
	rows: Awaited<ReturnType<typeof buildLastRelatedDecisionsStatement>>,
) {
	return rows.map((row) => ({
		interactionId: row.interactionId,
		decision:
			row.requestId === null
				? null
				: {
						requestId: row.requestId,
						subject: row.subject!,
						body: row.body!,
						decidedAt: row.decidedAt!,
					},
	}));
}

/** Latest answer for the same recipient and Work or decision source. */
export async function listLastRelatedDecisions(
	db: DbQueryClient,
	orgId: string,
	interactionIds: string[],
) {
	if (!interactionIds.length) return [];
	return formatLastRelatedDecisionRows(
		await buildLastRelatedDecisionsStatement(db, orgId, interactionIds),
	);
}

/**
 * Load all independent inbox enrichment sets in one database batch so Postgres
 * (single-connection Hyperdrive scope) pipelines them in one network round trip.
 */
export async function listWorkInteractionInboxEnrichment(
	db: DbQueryClient,
	input: {
		orgId: string;
		personId: string | null;
		requests: Array<{
			id: string;
			version: number;
			targetType: string | null;
			targetId: string | null;
			workItemId: string | null;
			creatorType: string;
			creatorId: string;
			creatorSessionId: string | null;
		}>;
		shortIds: readonly string[];
	},
) {
	type OutboundRows = Awaited<
		ReturnType<typeof buildOutboundInteractionOverlaysStatement>
	>;
	type PresentationRows = Awaited<
		ReturnType<typeof buildDecisionCardPresentationsStatement>
	>;
	type TediRows = Awaited<
		ReturnType<typeof buildTediDisplayNamesByIdsStatement>
	>;
	type ShortIdRows = Awaited<
		ReturnType<typeof buildWorkItemTitlesByShortIdsStatement>
	>;
	type SessionRows = Awaited<
		ReturnType<typeof buildExternalAgentSessionHarnessesByIdsStatement>
	>;
	type DraftRows = Awaited<ReturnType<typeof buildLatestReplyDraftsStatement>>;
	type DecisionRows = Awaited<
		ReturnType<typeof buildLastRelatedDecisionsStatement>
	>;
	type SourceWorkRows = Awaited<
		ReturnType<typeof buildCardSourceWorkStatement>
	>;

	if (!input.requests.length) {
		return {
			outboundRows: [] as OutboundInteractionOverlay[],
			presentations: [] as ReturnType<
				typeof formatDecisionCardPresentationRows
			>,
			tedis: [] as TediRows,
			references: [] as Array<{ shortId: string; title: string }>,
			sessions: [] as SessionRows,
			drafts: [] as DraftRows,
			decisions: [] as ReturnType<typeof formatLastRelatedDecisionRows>,
			sourceWork: new Map<string, string>(),
		};
	}

	const interactionIds = [...new Set(input.requests.map((r) => r.id))];
	const personalRequests = input.personId
		? input.requests.filter(
				(r) => r.targetType === "user" && r.targetId === input.personId,
			)
		: [];
	const presentationVersions = new Map(
		personalRequests.map((r) => [r.id, r.version]),
	);
	const tediIds = [
		...new Set(
			input.requests
				.filter((r) => r.creatorType === "tedi")
				.map((r) => r.creatorId),
		),
	];
	const normalizedShortIds = normalizeWorkItemShortIds(input.shortIds);
	const sessionIds = [
		...new Set(
			input.requests
				.filter(
					(r) =>
						r.creatorType === "external_agent" &&
						/^[0-9a-f-]{36}$/i.test(r.creatorSessionId ?? ""),
				)
				.map((r) => r.creatorSessionId!),
		),
	];
	const cardsWithoutWork = [
		...new Set(input.requests.filter((r) => !r.workItemId).map((r) => r.id)),
	];

	const statements: BatchItem<"sqlite">[] = [];
	const push = (stmt: BatchItem<"sqlite">) => {
		const index = statements.length;
		statements.push(stmt);
		return index;
	};

	const outboundIdx = push(
		buildOutboundInteractionOverlaysStatement(db, input.orgId, interactionIds),
	);
	const presentationIdx =
		input.personId && personalRequests.length
			? push(
					buildDecisionCardPresentationsStatement(db, {
						orgId: input.orgId,
						personId: input.personId,
						interactionIds: [...presentationVersions.keys()],
					}),
				)
			: -1;
	const tediIdx = tediIds.length
		? push(
				buildTediDisplayNamesByIdsStatement(db, {
					organizationId: input.orgId,
					ids: tediIds,
				}),
			)
		: -1;
	const shortIdIdx = normalizedShortIds.length
		? push(
				buildWorkItemTitlesByShortIdsStatement(db, {
					orgId: input.orgId,
					shortIds: normalizedShortIds,
				}),
			)
		: -1;
	const sessionIdx = sessionIds.length
		? push(
				buildExternalAgentSessionHarnessesByIdsStatement(db, {
					organizationId: input.orgId,
					sessionIds,
				}),
			)
		: -1;
	const draftIdx = push(
		buildLatestReplyDraftsStatement(db, input.orgId, interactionIds),
	);
	const decisionIdx = push(
		buildLastRelatedDecisionsStatement(db, input.orgId, interactionIds),
	);
	const sourceWorkIdx = cardsWithoutWork.length
		? push(buildCardSourceWorkStatement(db, input.orgId, cardsWithoutWork))
		: -1;

	const results = (await db.batch(batchNonEmpty(statements))) as unknown[];

	const sourceWork = new Map<string, string>();
	if (sourceWorkIdx >= 0) {
		for (const row of results[sourceWorkIdx] as SourceWorkRows) {
			sourceWork.set(row.cardId, row.workId);
		}
	}

	return {
		outboundRows: parseOutboundInteractionOverlayRows(
			results[outboundIdx] as OutboundRows,
		),
		presentations:
			presentationIdx >= 0
				? formatDecisionCardPresentationRows(
						results[presentationIdx] as PresentationRows,
						presentationVersions,
					)
				: [],
		tedis: tediIdx >= 0 ? (results[tediIdx] as TediRows) : [],
		references:
			shortIdIdx >= 0
				? matchWorkItemTitlesByShortIds(
						normalizedShortIds,
						results[shortIdIdx] as ShortIdRows,
					)
				: [],
		sessions: sessionIdx >= 0 ? (results[sessionIdx] as SessionRows) : [],
		drafts: results[draftIdx] as DraftRows,
		decisions: formatLastRelatedDecisionRows(
			results[decisionIdx] as DecisionRows,
		),
		sourceWork,
	};
}

/** Identifier-only projection for the MCP interaction event feed. */
export type RequestedWorkInteractionEventRow = Pick<
	WorkInteraction,
	| "id"
	| "workItemId"
	| "projectId"
	| "kind"
	| "targetType"
	| "targetId"
	| "creatorType"
	| "dueAt"
	| "createdAt"
>;

/** Org-scoped ascending keyset read; private content is never selected. */
export async function listRequestedWorkInteractionEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		laneRequestsOnly?: boolean;
		after: { at: string; id: string } | null;
		workItemId?: string;
		targetId?: string;
		kind?: WorkInteractionKind;
		limit: number;
	},
): Promise<RequestedWorkInteractionEventRow[]> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: workInteractions.id,
			workItemId: workInteractions.workItemId,
			projectId: workInteractions.projectId,
			kind: workInteractions.kind,
			targetType: workInteractions.targetType,
			targetId: workInteractions.targetId,
			creatorType: workInteractions.creatorType,
			dueAt: workInteractions.dueAt,
			createdAt: workInteractions.createdAt,
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				p.workItemId
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				p.targetId ? eq(workInteractions.targetId, p.targetId) : undefined,
				p.kind ? eq(workInteractions.kind, p.kind) : undefined,
				p.laneRequestsOnly
					? sql`${workInteractions.kind} = 'handoff' AND ${workInteractions.targetType} = 'user' AND ${workInteractions.workItemId} IS NOT NULL AND ${workInteractions.status} = 'open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt} > ${new Date().toISOString()}) AND ${jsonRead(db, workInteractions.metadata, ["laneRequest", "harness"])} IN ('codex','claude-code')`
					: undefined,
				sql`(${workInteractions.targetType}<>'user' OR coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed'))`,
				p.after
					? sql`(${workInteractions.createdAt}>${p.after.at} OR (${workInteractions.createdAt}=${p.after.at} AND ${workInteractions.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(p.limit);
}

/** Newest interaction position in the org, used to poll "from now". */
export async function getLatestWorkInteractionPosition(
	db: DbQueryClient,
	orgId: string,
): Promise<{ at: string; id: string } | null> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const [row] = await db
		.select({ at: workInteractions.createdAt, id: workInteractions.id })
		.from(workInteractions)
		.where(eq(workInteractions.orgId, orgId))
		.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id))
		.limit(1);
	return row ?? null;
}

/** ID-only response feed; joined parent scope is required for Work Item filters. */
export async function listWorkInteractionResponseEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		after: { at: string; id: string } | null;
		requestId?: string;
		workItemId?: string;
		responderType?: WorkInteractionTargetType;
		limit: number;
	},
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: workInteractionResponses.id,
			interactionId: workInteractionResponses.interactionId,
			responderType: workInteractionResponses.responderType,
			responderId: workInteractionResponses.responderId,
			respondedAt: workInteractionResponses.respondedAt,
			workItemId: workInteractions.workItemId,
		})
		.from(workInteractionResponses)
		.innerJoin(
			workInteractions,
			and(
				eq(workInteractions.orgId, workInteractionResponses.orgId),
				eq(workInteractions.id, workInteractionResponses.interactionId),
			),
		)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				p.requestId
					? eq(workInteractionResponses.interactionId, p.requestId)
					: undefined,
				p.workItemId
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				p.responderType
					? eq(workInteractionResponses.responderType, p.responderType)
					: undefined,
				p.after
					? sql`(${workInteractionResponses.respondedAt}>${p.after.at} OR (${workInteractionResponses.respondedAt}=${p.after.at} AND ${workInteractionResponses.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(
			asc(workInteractionResponses.respondedAt),
			asc(workInteractionResponses.id),
		)
		.limit(p.limit);
}

/** Newest response position in the org, used to poll "from now". */
export async function getLatestWorkInteractionResponsePosition(
	db: DbQueryClient,
	orgId: string,
): Promise<{ at: string; id: string } | null> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const [row] = await db
		.select({
			at: workInteractionResponses.respondedAt,
			id: workInteractionResponses.id,
		})
		.from(workInteractionResponses)
		.where(eq(workInteractionResponses.orgId, orgId))
		.orderBy(
			desc(workInteractionResponses.respondedAt),
			desc(workInteractionResponses.id),
		)
		.limit(1);
	return row ?? null;
}
