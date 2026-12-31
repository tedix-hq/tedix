/** Create Work interaction requests and validate who acts on them. */
import { WORK_INTERACTION_PROMPT_MAX } from "@tedix/api-contract/utils/work-interaction-text";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { jsonParameter } from "../../core-store/pg-sql";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import {
	interactionColumns,
	removeInteractionPaths,
} from "./interaction-store";
import { WorkInteractionConditionSchema } from "@tedix/api-contract/schemas/work-interactions";
import { CoverageHandoffSchema } from "@tedix/api-contract/schemas/coverage-handoff";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { recordCardCreationEdges } from "../decision-graph-writers/card-creation";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { nextInteractionDigestAt } from "./interaction-digests";
import {
	type WorkInteraction,
	type WorkInteractionKind,
	type WorkInteractionTargetType,
} from "../../schema/work-interactions";
import {
	WorkControlError,
	requireActivePrincipal,
	requireExternalSession,
	requireProject,
	requireWorkCase,
	requireWorkItem,
} from "./factory-validation";
import { noteWorkItemChange } from "../../core-store/work-change";
import { restoreExpiredWorkInteraction } from "@tedix/db/queries/work-items/interaction-expiry";
import { getWorkInteraction } from "./interaction-reads";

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
export const PROVIDER_SPEND_NOTICE_SCHEMA = "tedix.provider-spend-notice.v1";

async function validateRecipient(
	db: DbQueryClient,
	p: {
		orgId: string;
		targetType: WorkInteractionTargetType;
		targetId: string;
	},
) {
	try {
		await requireActivePrincipal(db, {
			orgId: p.orgId,
			type: p.targetType,
			id: p.targetId,
		});
	} catch (error) {
		if (error instanceof WorkControlError && error.code === "INVALID_PRINCIPAL")
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				`requestedFrom ${p.targetType}:${p.targetId} is not an active member of this organization`,
			);
		throw error;
	}
}

/** Each recipient owns a normal question. A single insert saves all of them or none. */
export async function createWorkQuestionGroup(
	db: DbQueryClient,
	p: {
		id: string;
		orgId: string;
		workItemId: string;
		creator: InteractionActor;
		subject: string;
		prompt: string;
		reason: string;
		dueAt?: string;
		expiresAt?: string;
		now: string;
		recipients: {
			id: string;
			userId: string;
			expiresAt?: string;
			metadata: Record<string, JsonValue>;
		}[];
	},
) {
	const fingerprint = JSON.stringify([
		p.creator.type,
		p.creator.id,
		p.creator.sessionId,
		p.creator.externalSessionKey,
		p.workItemId,
		p.subject,
		p.prompt,
		p.reason,
		p.dueAt,
		p.expiresAt,
		p.recipients[0]?.userId,
		p.recipients
			.slice(1)
			.map(({ userId }) => userId)
			.sort(),
	]);
	const key = await sha256Hex(fingerprint);
	const readRetry = async () => {
		const existing = await getWorkInteraction(db, {
			orgId: p.orgId,
			interactionId: p.id,
		});
		if (!existing) return;
		if (
			existing.metadata.questionGroupId !== p.id ||
			existing.metadata.questionGroupKey !== key
		)
			throw new WorkControlError(
				"CONFLICT",
				"This question ID already belongs to another request.",
			);
		return { primary: existing, inserted: [] };
	};
	const existing = await readRetry();
	if (existing) return existing;
	await validateActor(db, p.orgId, p.creator);
	const work = await requireWorkItem(db, p.orgId, p.workItemId);
	await Promise.all(
		p.recipients.map(({ userId }) =>
			validateRecipient(db, {
				orgId: p.orgId,
				targetType: "user",
				targetId: userId,
			}),
		),
	);

	const inserted = await db
		.insert(workInteractions)
		.values(
			p.recipients.map(({ id, userId, expiresAt, metadata }) => ({
				id,
				orgId: p.orgId,
				workItemId: p.workItemId,
				kind: "question" as const,
				subject: p.subject,
				prompt: p.prompt,
				creatorType: p.creator.type,
				creatorId: p.creator.id,
				creatorSessionId: p.creator.sessionId,
				creatorExternalSessionKey: p.creator.externalSessionKey,
				targetType: "user" as const,
				targetId: userId,
				dueAt: p.dueAt,
				expiresAt,
				createdAt: p.now,
				metadata: {
					...metadata,
					reason: p.reason,
					questionGroupId: p.id,
					questionGroupUserId: userId,
					...(id === p.id ? { questionGroupKey: key } : {}),
				},
			})),
		)
		.returning(interactionColumns(db))
		.catch(async (error: unknown) => {
			// A concurrent retry can win between the first read and the insert.
			const retry = await readRetry();
			if (retry) return [];
			throw error;
		});
	if (!inserted.length) {
		const retry = await readRetry();
		if (retry) return retry;
	}
	const primary = inserted.find((row) => row.id === p.id);
	if (!primary)
		throw new WorkControlError(
			"CONFLICT",
			"Could not save the shared question.",
		);
	noteWorkItemChange(p.orgId, p.workItemId);
	for (const request of inserted)
		await recordCardCreationEdges(db, request, work);
	return { primary, inserted };
}

export async function createWorkInteraction(
	db: DbQueryClient,
	p: CreateWorkInteractionParams,
): Promise<WorkInteraction> {
	const isOrganizationSpendNotice =
		p.creator.type === "system" &&
		p.kind === "question" &&
		p.targetType === "user" &&
		p.metadata?.schema === PROVIDER_SPEND_NOTICE_SCHEMA;
	if (!p.workItemId && !p.caseId && !p.projectId && !isOrganizationSpendNotice)
		throw new WorkControlError(
			"NOT_FOUND",
			"Interaction requires work, case, or project context",
		);
	if (!p.targetType || !p.targetId)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Interaction requires an exact target type and id",
		);
	// Refuse rather than cut: only the caller knows where the full text is kept.
	if (p.prompt.trim().length > WORK_INTERACTION_PROMPT_MAX)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			`Request prompt has ${p.prompt.trim().length} characters; the limit is ${WORK_INTERACTION_PROMPT_MAX}`,
		);
	await validateActor(db, p.orgId, p.creator);
	await validateRecipient(db, p);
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
				"Invalid interaction clearing condition: metadata.resolveWhen must be {kind: 'blocker_resolved' | 'ci_green', workItemId: <uuid>}",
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
		sql`${workInteractions.creatorSessionId} ${sql`IS NOT DISTINCT FROM`} ${creatorSessionId}`,
		sql`${workInteractions.creatorExternalSessionKey} ${sql`IS NOT DISTINCT FROM`} ${p.creator.externalSessionKey ?? null}`,
		sql`${workInteractions.workItemId} ${sql`IS NOT DISTINCT FROM`} ${p.workItemId ?? null}`,
		sql`${workInteractions.caseId} ${sql`IS NOT DISTINCT FROM`} ${p.caseId ?? null}`,
		sql`${workInteractions.projectId} ${sql`IS NOT DISTINCT FROM`} ${p.projectId ?? null}`,
		eq(workInteractions.targetType, p.targetType),
		eq(workInteractions.targetId, p.targetId),
		eq(workInteractions.kind, p.kind),
		eq(workInteractions.subject, p.subject),
		eq(workInteractions.prompt, p.prompt),
		sql`${removeInteractionPaths(db, workInteractions.metadata, [["notification"], ["followThrough"]])} = ${removeInteractionPaths(db, jsonParameter(metadata), [["notification"], ["followThrough"]])}`,
		p.metadata?.blockerRouting
			? undefined
			: sql`${workInteractions.dueAt} ${sql`IS NOT DISTINCT FROM`} ${p.dueAt ?? null} AND ${workInteractions.expiresAt} ${sql`IS NOT DISTINCT FROM`} ${p.expiresAt ?? null}`,
	);
	const dedupe = ["question", "input"].includes(p.kind);
	const insert = db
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
					metadata: sql<string>`${jsonParameter(metadata)}`.as("metadata"),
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
		.returning(interactionColumns(db));
	// Lock before the insert's READ COMMITTED snapshot so two equivalent asks
	// cannot both miss each other.
	const [created] = dedupe
		? (
				await db.batch([
					db
						.select({
							lock: sql`pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["work-interaction-ask", p.orgId, p.creator.type, p.creator.id, p.targetType, p.targetId, p.kind])}, 0))`,
						})
						.from(sql`(SELECT 1) AS ask_lock`),
					insert,
				])
			)[1]
		: await insert;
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
		const coverage = CoverageHandoffSchema.safeParse(
			metadata.coverageHandoff,
		).data;
		if (
			!existing ||
			existing.creatorType !== p.creator.type ||
			existing.creatorId !== p.creator.id ||
			existing.kind !== p.kind ||
			existing.workItemId !== (p.workItemId ?? null) ||
			existing.caseId !== (p.caseId ?? null) ||
			existing.projectId !== (p.projectId ?? null) ||
			(coverage !== undefined &&
				(existing.targetType !== p.targetType ||
					existing.targetId !== p.targetId ||
					existing.creatorSessionId !== creatorSessionId ||
					existing.creatorExternalSessionKey !==
						(p.creator.externalSessionKey ?? null) ||
					existing.subject !== p.subject ||
					existing.prompt !== p.prompt ||
					JSON.stringify(
						CoverageHandoffSchema.safeParse(existing.metadata.coverageHandoff)
							.data,
					) !== JSON.stringify(coverage)))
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
