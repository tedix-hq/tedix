/** Delegate, cancel or snooze an open Work interaction request without answering it. */
import { coreTable } from "../../core-store/client";
import { jsonWrite } from "../../core-store/dialect";
import { interactionColumns } from "./interaction-store";
import { retireDecisionReviews } from "./decision-review-retirement";
import { and, eq, exists, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { tedis as d1Tedis } from "../../schema/tedis";
import { WorkControlError, requireActivePrincipal } from "./factory-validation";
import { noteWorkItemChange } from "../../core-store/work-change";
import {
	getWorkInteraction,
	validateActor,
	type InteractionActor,
} from "./interactions";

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
	const isWorkOwnerOfCancellableRequest = and(
		or(
			eq(workInteractions.kind, "handoff"),
			sql`${workInteractions.targetType} IN ('tedi', 'external_agent')`,
		),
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
						: [or(isCreator, isRecipient, isWorkOwnerOfCancellableRequest)]),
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
