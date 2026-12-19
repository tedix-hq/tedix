import type {
	RepositoryCandidatePreparation,
	RepositoryCandidatePublicationObservation,
} from "@tedix/api-contract/schemas/repository-candidate";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	and,
	desc,
	eq,
	exists,
	inArray,
	isNull,
	lt,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { jsonParameter, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkEvidence,
	type WorkEvidenceDisposition,
	workEvidence as d1WorkEvidence,
} from "../../schema/work-evidence";
import type { WorkActorType } from "../../schema/work-item-enums";
import {
	ACTIVE_ATTEMPT_STATES,
	getScopedWorkItem,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";

function evidenceTables(db: DbQueryClient) {
	return {
		workAttempts: coreTable(db, d1WorkAttempts),
		workEvidence: coreTable(db, d1WorkEvidence),
		workEvents: coreTable(db, d1WorkEvents),
	};
}

function evidenceEventInsert(
	db: DbQueryClient,
	params: {
		orgId: string;
		evidenceId: string;
		expectedVersion: number;
		disposition: WorkEvidenceDisposition;
		eventType: string;
		actor: WorkActor;
		occurredAt: string;
		payload: Record<string, JsonValue>;
	},
) {
	const { workEvidence, workEvents } = evidenceTables(db);
	return db.insert(workEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				orgId: workEvidence.orgId,
				workItemId: workEvidence.workItemId,
				attemptId: workEvidence.attemptId,
				eventType: sql<string>`${params.eventType}`.as("event_type"),
				actorType: sql<WorkActorType>`${params.actor.type}`.as("actor_type"),
				actorId: sql<string>`${params.actor.id}`.as("actor_id"),
				actorSessionId: sql<
					string | null
				>`${params.actor.sessionId ?? null}`.as("actor_session_id"),
				payload: sql<
					Record<string, JsonValue>
				>`${jsonParameter(db, params.payload)}`.as("payload"),
				occurredAt: sql<string>`${params.occurredAt}`.as("occurred_at"),
			})
			.from(workEvidence)
			.where(
				and(
					eq(workEvidence.orgId, params.orgId),
					eq(workEvidence.id, params.evidenceId),
					eq(workEvidence.version, params.expectedVersion),
					eq(workEvidence.disposition, params.disposition),
				),
			),
	);
}

/**
 * Record one evidence observation against a claim key.
 *
 * Evidence is telemetry, not a gate
 * (`decisions/minimal-gates-over-pre-proof.md`): the declared
 * `evidenceKinds` allowlist no longer decides whether a row may be written, and
 * nothing here reviews, corroborates, or blocks. What remains is storage
 * integrity — the attempt fence derives `orgId`/`workItemId` from the
 * `work_attempts` row rather than from the caller, so an expired or foreign
 * executor cannot write onto another agent's item — plus org scoping and the
 * batch-conditioned `evidence.submitted` event.
 */
export async function submitWorkItemEvidence(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId?: string;
		externalSessionKey?: string;
		claimKey: string;
		kind: string;
		uri: string;
		digest?: string;
		mediaType?: string;
		label?: string;
		submittedBy: WorkActor;
		submittedAt?: string;
		metadata?: Record<string, JsonValue>;
	},
): Promise<WorkEvidence> {
	const { workAttempts, workEvidence } = evidenceTables(db);
	if (
		params.kind === "repository_candidate_publication" ||
		params.claimKey.startsWith("repository_candidate_publication:")
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Publication observations are server-derived only",
		);
	const submittedAt = params.submittedAt ?? new Date().toISOString();
	// Org scoping: resolves (and refuses) the item before anything is written.
	const item = await getScopedWorkItem(db, params.orgId, params.workItemId);
	// The accountable owner may post evidence on their own Work (or its Check)
	// without an Attempt, for example a live check only they could see. It can
	// let a Check that waits for such a prerequisite run again.
	const ownerEvidence =
		params.submittedBy.type === "user" &&
		item.accountableOwnerType === "user" &&
		item.accountableOwnerId === params.submittedBy.id;
	if (
		!params.attemptId &&
		params.submittedBy.type !== "system" &&
		!ownerEvidence
	) {
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			"Executor evidence requires an active attempt fence; only the accountable owner can add evidence without one",
		);
	}
	const evidenceId = crypto.randomUUID();
	const directEvidence = !params.attemptId;
	const insertEvidence = directEvidence
		? db
				.insert(workEvidence)
				.values({
					id: evidenceId,
					orgId: params.orgId,
					workItemId: params.workItemId,
					claimKey: params.claimKey,
					kind: params.kind,
					uri: params.uri,
					digest: params.digest,
					mediaType: params.mediaType,
					label: params.label,
					submittedByType: params.submittedBy.type,
					submittedById: params.submittedBy.id,
					submittedBySessionId: params.submittedBy.sessionId,
					disposition: "pending",
					submittedAt,
					metadata: params.metadata ?? {},
				})
				.returning()
		: db
				.insert(workEvidence)
				.select(
					db
						.select({
							id: sql<string>`${evidenceId}`.as("id"),
							workItemId: workAttempts.workItemId,
							orgId: workAttempts.orgId,
							attemptId: workAttempts.id,
							claimKey: sql<string>`${params.claimKey}`.as("claim_key"),
							kind: sql<string>`${params.kind}`.as("kind"),
							uri: sql<string>`${params.uri}`.as("uri"),
							digest: sql<string | null>`${params.digest ?? null}`.as("digest"),
							mediaType: sql<string | null>`${params.mediaType ?? null}`.as(
								"media_type",
							),
							label: sql<string | null>`${params.label ?? null}`.as("label"),
							submittedByType:
								sql<WorkActorType>`${params.submittedBy.type}`.as(
									"submitted_by_type",
								),
							submittedById: sql<string>`${params.submittedBy.id}`.as(
								"submitted_by_id",
							),
							submittedBySessionId: sql<
								string | null
							>`${params.submittedBy.sessionId ?? null}`.as(
								"submitted_by_session_id",
							),
							disposition: sql<"pending">`'pending'`.as("disposition"),
							reviewedByType: sql<null>`NULL`.as("reviewed_by_type"),
							reviewedById: sql<null>`NULL`.as("reviewed_by_id"),
							reviewedBySessionId: sql<null>`NULL`.as("reviewed_by_session_id"),
							reviewReason: sql<null>`NULL`.as("review_reason"),
							submittedAt: sql<string>`${submittedAt}`.as("submitted_at"),
							reviewedAt: sql<null>`NULL`.as("reviewed_at"),
							version: sql<number>`1`.as("version"),
							metadata: sql<
								Record<string, JsonValue>
							>`${jsonParameter(db, params.metadata ?? {})}`.as("metadata"),
						})
						.from(workAttempts)
						.where(
							and(
								eq(workAttempts.id, params.attemptId!),
								eq(workAttempts.orgId, params.orgId),
								eq(workAttempts.workItemId, params.workItemId),
								eq(
									workAttempts.executorType,
									params.submittedBy.type as "tedi" | "external_agent",
								),
								eq(workAttempts.executorId, params.submittedBy.id),
								params.submittedBy.sessionId
									? eq(
											workAttempts.executorSessionId,
											params.submittedBy.sessionId,
										)
									: isNull(workAttempts.executorSessionId),
								params.externalSessionKey
									? eq(
											workAttempts.externalSessionKey,
											params.externalSessionKey,
										)
									: isNull(workAttempts.externalSessionKey),
								inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
								sql`(${workAttempts.expiresAt} IS NULL OR ${workAttempts.expiresAt} > ${submittedAt})`,
							),
						),
				)
				.returning();
	const submitEvent = evidenceEventInsert(db, {
		orgId: params.orgId,
		evidenceId,
		expectedVersion: 1,
		disposition: "pending",
		eventType: "evidence.submitted",
		actor: params.submittedBy,
		occurredAt: submittedAt,
		payload: { evidenceId, claimKey: params.claimKey, kind: params.kind },
	});
	const [evidenceRows] = await db.batch([insertEvidence, submitEvent]);
	const evidence = evidenceRows[0];
	if (!evidence)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);
	announceCommittedWorkItemChange(evidence.orgId, evidence.workItemId);
	return evidence;
}

interface ListWorkItemEvidenceParams {
	orgId: string;
	workItemId: string;
	attemptId?: string;
	claimKey?: string;
	disposition?: WorkEvidence["disposition"];
	cursor?: { submittedAt: string; id: string };
	limit?: number;
}

function buildWorkItemEvidencePage(
	db: DbQueryClient,
	params: ListWorkItemEvidenceParams,
	limit: number,
) {
	const { workEvidence } = evidenceTables(db);
	return db
		.select()
		.from(workEvidence)
		.where(
			and(
				eq(workEvidence.orgId, params.orgId),
				eq(workEvidence.workItemId, params.workItemId),
				params.attemptId
					? eq(workEvidence.attemptId, params.attemptId)
					: undefined,
				params.claimKey
					? eq(workEvidence.claimKey, params.claimKey)
					: undefined,
				params.disposition
					? eq(workEvidence.disposition, params.disposition)
					: undefined,
				params.cursor
					? or(
							lt(workEvidence.submittedAt, params.cursor.submittedAt),
							and(
								eq(workEvidence.submittedAt, params.cursor.submittedAt),
								lt(workEvidence.id, params.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workEvidence.submittedAt), desc(workEvidence.id))
		.limit(limit + 1);
}

function workItemEvidencePage(rows: WorkEvidence[], limit: number) {
	const data = rows.slice(0, limit),
		last = data.at(-1);
	return {
		data,
		nextCursor:
			rows.length > limit && last
				? { submittedAt: last.submittedAt, id: last.id }
				: null,
	};
}

export async function listWorkItemEvidence(
	db: DbQueryClient,
	params: ListWorkItemEvidenceParams,
) {
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 50)), 100);
	return workItemEvidencePage(
		await buildWorkItemEvidencePage(db, params, limit),
		limit,
	);
}

/** Reuse the indexed evidence read for the members on one bounded group page. */
export async function listGroupVerificationEvidence(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
) {
	const limit = 3;
	const [first, ...rest] = workItemIds.map((workItemId) =>
		buildWorkItemEvidencePage(
			db,
			{ orgId, workItemId, claimKey: "verification" },
			limit,
		),
	);
	if (!first) return [];
	const pages = await db.batch([first, ...rest]);
	return pages.map((rows) => workItemEvidencePage(rows, limit));
}

export async function getWorkItemEvidence(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; evidenceId: string },
): Promise<WorkEvidence | null> {
	const { workEvidence } = evidenceTables(db);
	const [row] = await db
		.select()
		.from(workEvidence)
		.where(
			and(
				eq(workEvidence.orgId, params.orgId),
				eq(workEvidence.workItemId, params.workItemId),
				eq(workEvidence.id, params.evidenceId),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Append observed provider facts without reviving or mutating a historical Attempt. */
export async function recordRepositoryCandidatePublicationObservation(
	db: DbQueryClient,
	params: {
		preparation: RepositoryCandidatePreparation;
		observation: RepositoryCandidatePublicationObservation;
		observedBy: {
			type: "external_agent" | "tedi";
			id: string;
			sessionId?: string;
			userId: string | null;
		};
	},
): Promise<WorkEvidence> {
	const { workAttempts, workEvidence, workEvents } = evidenceTables(db);
	const p = params.preparation,
		d = p.descriptor,
		o = params.observation;
	const { observedAt: _time, ...fact } = o;
	const digest = await sha256Hex(
		JSON.stringify({
			preparationDigest: p.preparationDigest,
			...fact,
			observedBy: params.observedBy,
		}),
	);
	const claimDigest = await sha256Hex(
		JSON.stringify({
			orgId: d.organizationId,
			workItemId: d.workItemId,
			attemptId: d.attemptId,
			preparationDigest: p.preparationDigest,
		}),
	);
	const id = crypto.randomUUID(),
		claimKey = `repository_candidate_publication:${claimDigest}`,
		uri = `artifacts:${d.repositoryId}/commits/${p.commitRevision}`;
	const recordedPreparation = and(
		eq(workAttempts.id, d.attemptId),
		eq(workAttempts.orgId, d.organizationId),
		eq(workAttempts.workItemId, d.workItemId),
		sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidatePublication", "preparation", "preparationDigest"])}=${p.preparationDigest}`,
	);
	const recordedPreparationExists = exists(
		db
			.select({ id: workAttempts.id })
			.from(workAttempts)
			.where(recordedPreparation),
	);
	const [attempt] = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(recordedPreparation)
		.limit(1);
	if (!attempt)
		throw new WorkFactoryError(
			"NOT_READY",
			"Publication preparation is unavailable for observation",
		);
	const trustedIdentity = and(
		eq(workEvidence.orgId, d.organizationId),
		eq(workEvidence.workItemId, d.workItemId),
		eq(workEvidence.kind, "repository_candidate_publication"),
		eq(workEvidence.submittedByType, "system"),
		eq(workEvidence.submittedById, "repository-candidate-publication"),
		sql`${jsonRead(db, workEvidence.metadata, ["originalAttemptId"])}=${d.attemptId}`,
		sql`${jsonRead(db, workEvidence.metadata, ["preparationDigest"])}=${p.preparationDigest}`,
	);
	// Normalize only this producer's legacy keys; immutable facts and their events remain intact.
	await db
		.update(workEvidence)
		.set({
			claimKey: sql`${`repository_candidate_publication:${p.preparationDigest.slice(0, 32)}:`} || ${workEvidence.id}`,
		})
		.where(
			and(
				trustedIdentity,
				eq(
					workEvidence.claimKey,
					`repository_candidate_publication:${d.attemptId}:${p.preparationDigest}`,
				),
				recordedPreparationExists,
			),
		);
	const readFact = async () => {
		const [row] = await db
			.select()
			.from(workEvidence)
			.where(
				and(
					trustedIdentity,
					recordedPreparationExists,
					eq(workEvidence.uri, uri),
					eq(workEvidence.digest, digest),
				),
			)
			.limit(1);
		return row;
	};
	const existing = await readFact();
	if (existing) return existing;
	const metadata = {
		originalAttemptId: d.attemptId,
		preparationDigest: p.preparationDigest,
		publication: o,
		observedBy: params.observedBy,
	};
	const insert = db
		.insert(workEvidence)
		.select(
			db
				.select({
					id: sql<string>`${id}`.as("id"),
					workItemId: workAttempts.workItemId,
					orgId: workAttempts.orgId,
					attemptId: sql<null>`NULL`.as("attempt_id"),
					claimKey: sql<string>`${claimKey}`.as("claim_key"),
					kind: sql<string>`'repository_candidate_publication'`.as("kind"),
					uri: sql<string>`${uri}`.as("uri"),
					digest: sql<string>`${digest}`.as("digest"),
					mediaType: sql<string>`'application/json'`.as("media_type"),
					label: sql<string>`'Repository candidate publication observation'`.as(
						"label",
					),
					submittedByType: sql<WorkActorType>`'system'`.as("submitted_by_type"),
					submittedById: sql<string>`'repository-candidate-publication'`.as(
						"submitted_by_id",
					),
					submittedBySessionId: sql<null>`NULL`.as("submitted_by_session_id"),
					disposition: sql<"pending">`'pending'`.as("disposition"),
					reviewedByType: sql<null>`NULL`.as("reviewed_by_type"),
					reviewedById: sql<null>`NULL`.as("reviewed_by_id"),
					reviewedBySessionId: sql<null>`NULL`.as("reviewed_by_session_id"),
					reviewReason: sql<null>`NULL`.as("review_reason"),
					submittedAt: sql<string>`${o.observedAt}`.as("submitted_at"),
					reviewedAt: sql<null>`NULL`.as("reviewed_at"),
					version: sql<number>`1`.as("version"),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, metadata)}`.as("metadata"),
				})
				.from(workAttempts)
				.where(recordedPreparation),
		)
		.onConflictDoNothing()
		.returning();
	const [, events] = await db.batch([
		insert,
		evidenceEventInsert(db, {
			orgId: d.organizationId,
			evidenceId: id,
			expectedVersion: 1,
			disposition: "pending",
			eventType: "evidence.submitted",
			actor: { type: "system", id: "repository-candidate-publication" },
			occurredAt: o.observedAt,
			payload: {
				evidenceId: id,
				claimKey,
				kind: "repository_candidate_publication",
			},
		}).returning({
			orgId: workEvents.orgId,
			workItemId: workEvents.workItemId,
		}),
	]);
	const event = events[0];
	if (event) announceCommittedWorkItemChange(event.orgId, event.workItemId);
	const evidence = await readFact();
	if (!evidence)
		throw new WorkFactoryError(
			"NOT_READY",
			"Publication preparation is unavailable for observation",
		);
	return evidence;
}

export async function getRepositoryCandidatePublicationEffect(
	db: DbQueryClient,
	p: RepositoryCandidatePreparation,
): Promise<"acknowledged" | "observed" | null> {
	const { workEvidence } = evidenceTables(db);
	const rows = await db
		.select({
			rank: sql<number>`max(CASE ${jsonRead(db, workEvidence.metadata, ["publication", "effect"])} WHEN 'acknowledged' THEN 2 WHEN 'observed' THEN 1 ELSE 0 END)`.as(
				"rank",
			),
		})
		.from(workEvidence)
		.where(
			and(
				eq(workEvidence.orgId, p.descriptor.organizationId),
				eq(workEvidence.workItemId, p.descriptor.workItemId),
				eq(workEvidence.kind, "repository_candidate_publication"),
				eq(workEvidence.submittedByType, "system"),
				eq(workEvidence.submittedById, "repository-candidate-publication"),
				sql`${jsonRead(db, workEvidence.metadata, ["preparationDigest"])}=${p.preparationDigest}`,
				sql`${jsonRead(db, workEvidence.metadata, ["publication", "effect"])} IN ('acknowledged','observed')`,
			),
		);
	return Number(rows[0]?.rank) === 2
		? "acknowledged"
		: Number(rows[0]?.rank) === 1
			? "observed"
			: null;
}
