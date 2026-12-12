/**
 * Query helpers for durable workstation leases.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	leasePayloadStore,
	resolveLeaseBody,
	sharedLeaseMetadata,
	workstationBundleTables,
} from "@tedix/db/queries/workstation-lease-payload";
import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	type WorkstationLeaseRow,
	type WorkstationParticipantRow,
	type WorkstationRow,
	type WorkstationSessionRow,
	workstationLeases,
	workstationLeases as schemaWorkstationLeases,
	workstationParticipants,
	workstationSessions,
} from "../schema/workstations";

const COMMIT_SHA = /^[a-f0-9]{40}$/;

export async function bindWorkstationLeaseRepositoryAuthority(
	db: DbClient,
	input: {
		leaseId: string;
		orgId: string;
		workItemId: string;
		attemptId: string;
		generationId: string;
		repositoryPath: string;
		repoStartSha: string;
		preparedStartSha?: string;
	},
): Promise<WorkstationLeaseRow> {
	const workstationLeases = coreTable(db, schemaWorkstationLeases);
	const now = new Date().toISOString();
	if (!COMMIT_SHA.test(input.repoStartSha))
		throw new Error("invalid repo start");
	if (input.preparedStartSha && !COMMIT_SHA.test(input.preparedStartSha))
		throw new Error("invalid prepared start");
	if (!/^[^/]+\/[^/]+$/.test(input.repositoryPath))
		throw new Error("invalid repository path");
	await db
		.update(workstationLeases)
		.set({
			attemptId: input.attemptId,
			repositoryPath: input.repositoryPath,
			repoStartSha: input.repoStartSha,
			...(input.preparedStartSha
				? { preparedStartSha: input.preparedStartSha }
				: {}),
		})
		.where(
			and(
				eq(workstationLeases.id, input.leaseId),
				eq(workstationLeases.orgId, input.orgId),
				eq(workstationLeases.workItemId, input.workItemId),
				eq(workstationLeases.attemptId, input.attemptId),
				eq(workstationLeases.bodyGenerationId, input.generationId),
				inArray(workstationLeases.status, [
					"provisioning",
					"active",
					"degraded",
				]),
				or(
					isNull(workstationLeases.expiresAt),
					sql`${workstationLeases.expiresAt} > ${now}`,
				),
				or(
					isNull(workstationLeases.repositoryPath),
					eq(workstationLeases.repositoryPath, input.repositoryPath),
				),
				or(
					isNull(workstationLeases.repoStartSha),
					eq(workstationLeases.repoStartSha, input.repoStartSha),
				),
				input.preparedStartSha
					? or(
							isNull(workstationLeases.preparedStartSha),
							eq(workstationLeases.preparedStartSha, input.preparedStartSha),
						)
					: undefined,
			),
		);
	const row = (
		await db
			.select()
			.from(workstationLeases)
			.where(eq(workstationLeases.id, input.leaseId))
			.limit(1)
	)[0];
	if (
		!row ||
		row.attemptId !== input.attemptId ||
		row.orgId !== input.orgId ||
		row.workItemId !== input.workItemId ||
		row.bodyGenerationId !== input.generationId ||
		(row.status !== "provisioning" &&
			row.status !== "active" &&
			row.status !== "degraded") ||
		(row.expiresAt !== null && row.expiresAt <= now) ||
		row.repositoryPath !== input.repositoryPath ||
		row.repoStartSha !== input.repoStartSha ||
		(input.preparedStartSha && row.preparedStartSha !== input.preparedStartSha)
	)
		throw new Error("workstation repository authority changed");
	return resolveLeaseBody(db, row);
}

export async function getWorkstationInspectionAuthority(
	db: DbClient,
	input: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		tediId: string;
		at?: string;
	},
): Promise<WorkstationLeaseRowBundle | null> {
	const rows = await db
		.select({ id: workstationLeases.id })
		.from(workstationLeases)
		.innerJoin(
			workstationParticipants,
			and(
				eq(workstationParticipants.leaseId, workstationLeases.id),
				eq(workstationParticipants.tediId, input.tediId),
				eq(workstationParticipants.orgId, input.orgId),
				eq(workstationParticipants.status, "active"),
			),
		)
		.where(
			and(
				eq(workstationLeases.orgId, input.orgId),
				eq(workstationLeases.workItemId, input.workItemId),
				eq(workstationLeases.attemptId, input.attemptId),
				inArray(workstationLeases.status, ["active", "degraded"]),
				or(
					isNull(workstationLeases.expiresAt),
					sql`${workstationLeases.expiresAt} > ${input.at ?? new Date().toISOString()}`,
				),
				isNotNull(workstationLeases.bodyGenerationId),
				isNotNull(workstationLeases.bodyInstanceName),
				isNotNull(workstationLeases.repositoryPath),
				isNotNull(workstationLeases.preparedStartSha),
			),
		)
		.limit(2);
	if (rows.length !== 1) return null;
	return getWorkstationLeaseBundle(db, rows[0]!.id);
}

export type WorkstationLeaseRowBundle = {
	workstation: WorkstationRow;
	workstationLease: WorkstationLeaseRow & {
		participants: WorkstationParticipantRow[];
		sessions: WorkstationSessionRow[];
	};
};

export async function getWorkstationLeaseBundle(
	db: DbClient,
	leaseId: string,
	options: { sessionLimit?: number } = {},
): Promise<WorkstationLeaseRowBundle | null> {
	const {
		workstations,
		workstationLeases,
		workstationParticipants,
		workstationSessions,
	} = workstationBundleTables(db);
	const leaseRows = await db
		.select()
		.from(workstationLeases)
		.where(eq(workstationLeases.id, leaseId))
		.limit(1);
	if (!leaseRows[0]) return null;
	const leaseRow = await resolveLeaseBody(db, leaseRows[0]);

	const workstationRows = await db
		.select()
		.from(workstations)
		.where(eq(workstations.id, leaseRow.workstationId))
		.limit(1);
	const workstationRow = workstationRows[0];
	if (!workstationRow) return null;

	const sessionLimit = Math.max(1, Math.min(options.sessionLimit ?? 25, 100));
	const [participantRows, newestSessionRows] = await Promise.all([
		db
			.select()
			.from(workstationParticipants)
			.where(eq(workstationParticipants.leaseId, leaseRow.id))
			.orderBy(
				asc(workstationParticipants.joinedAt),
				asc(workstationParticipants.id),
			),
		db
			.select()
			.from(workstationSessions)
			.where(eq(workstationSessions.leaseId, leaseRow.id))
			.orderBy(
				desc(workstationSessions.startedAt),
				desc(workstationSessions.id),
			)
			.limit(sessionLimit),
	]);

	const sessions = newestSessionRows.reverse();
	return {
		workstation: workstationRow,
		workstationLease: {
			...leaseRow,
			participants: participantRows,
			sessions,
		},
	};
}

/**
 * Replace one session's metadata inside its lease. Callers read the session
 * from the lease bundle, patch the JSON document, and write the whole record
 * back — the update is scoped by lease so a foreign session id cannot write.
 */
export async function updateWorkstationSessionMetadata(
	db: DbClient,
	input: {
		leaseId: string;
		sessionId: string;
		metadata: Record<string, JsonValue>;
	},
): Promise<WorkstationSessionRow | null> {
	const rows = await db
		.update(workstationSessions)
		.set({ metadata: input.metadata })
		.where(
			and(
				eq(workstationSessions.id, input.sessionId),
				eq(workstationSessions.leaseId, input.leaseId),
			),
		)
		.returning();
	return rows[0] ?? null;
}

export async function upsertWorkstationLeaseBundle(
	db: DbClient,
	bundle: WorkstationLeaseRowBundle,
): Promise<WorkstationLeaseRowBundle> {
	const {
		workstations,
		workstationLeases,
		workstationParticipants,
		workstationSessions,
	} = workstationBundleTables(db);
	const { workstation, workstationLease } = bundle;
	const now = new Date().toISOString();
	if (
		workstation.id !== workstationLease.workstationId ||
		workstation.orgId !== workstationLease.orgId
	)
		throw new Error("workstation bundle parent authority mismatch");
	const ownerPredicate = and(
		workstationLease.orgId === null
			? isNull(workstationLeases.orgId)
			: eq(workstationLeases.orgId, workstationLease.orgId),
		workstationLease.workItemId === null
			? isNull(workstationLeases.workItemId)
			: eq(workstationLeases.workItemId, workstationLease.workItemId),
		workstationLease.attemptId === null
			? isNull(workstationLeases.attemptId)
			: eq(workstationLeases.attemptId, workstationLease.attemptId),
	);
	const existingLease = (
		await db
			.select({
				payloadRevision: workstationLeases.payloadRevision,
				orgId: workstationLeases.orgId,
				workItemId: workstationLeases.workItemId,
				attemptId: workstationLeases.attemptId,
				workstationId: workstationLeases.workstationId,
			})
			.from(workstationLeases)
			.where(eq(workstationLeases.id, workstationLease.id))
			.limit(1)
	)[0];
	if (
		existingLease &&
		(existingLease.orgId !== workstationLease.orgId ||
			existingLease.workItemId !== workstationLease.workItemId ||
			existingLease.attemptId !== workstationLease.attemptId ||
			existingLease.workstationId !== workstationLease.workstationId)
	)
		throw new Error("workstation lease owner authority changed");
	const existingWorkstation = (
		await db
			.select({ orgId: workstations.orgId })
			.from(workstations)
			.where(eq(workstations.id, workstation.id))
			.limit(1)
	)[0];
	if (existingWorkstation && existingWorkstation.orgId !== workstation.orgId)
		throw new Error("workstation parent authority changed");

	// Existing inline payloads stay in place until a separately authorized
	// migration. For new pilot leases publish the immutable body before its pointer.
	const {
		orgId,
		id: leaseId,
		approvalIds,
		artifactRefs,
		capabilities,
		adapters,
	} = workstationLease;
	const body = {
		approvalIds,
		artifactRefs,
		capabilities,
		adapters,
		metadata: workstationLease.metadata,
	};
	let payloadRevision: string | null = null;
	if (orgId && (!existingLease || existingLease.payloadRevision)) {
		const store = leasePayloadStore(db, orgId);
		payloadRevision =
			(await store?.saveWorkstationLeaseRefs?.({ orgId, leaseId, ...body })) ??
			null;
		if (existingLease?.payloadRevision && !payloadRevision)
			throw new Error("Missing workstation lease payload store");
	}
	const refs = payloadRevision
		? {
				payloadRevision,
				approvalIds: [],
				artifactRefs: [],
				capabilities: [],
				adapters: [],
				metadata: sharedLeaseMetadata(body.metadata),
			}
		: { payloadRevision, ...body };

	const workstationClaim = db
		.insert(workstations)
		.values({
			id: workstation.id,
			profileId: workstation.profileId,
			orgId: workstation.orgId,
			status: workstation.status,
			seats: workstation.seats,
			capabilities: workstation.capabilities,
			adapters: workstation.adapters,
			artifactRefs: workstation.artifactRefs,
			metadata: workstation.metadata,
			createdAt: workstation.createdAt,
			updatedAt: workstation.updatedAt ?? now,
		})
		.onConflictDoNothing();
	const leaseClaim = db
		.insert(workstationLeases)
		.values({
			id: workstationLease.id,
			workstationId: workstationLease.workstationId,
			profileId: workstationLease.profileId,
			orgId: workstationLease.orgId,
			workItemId: workstationLease.workItemId,
			attemptId: workstationLease.attemptId,
			repositoryPath: workstationLease.repositoryPath,
			repoStartSha: workstationLease.repoStartSha,
			preparedStartSha: workstationLease.preparedStartSha,
			kernelRunId: workstationLease.kernelRunId,
			traceBundleId: workstationLease.traceBundleId,
			status: workstationLease.status,
			...refs,
			createdAt: workstationLease.createdAt,
			updatedAt: workstationLease.updatedAt,
			expiresAt: workstationLease.expiresAt,
			releasedAt: workstationLease.releasedAt,
		})
		.onConflictDoUpdate({
			target: workstationLeases.id,
			setWhere: and(
				ownerPredicate,
				payloadRevision
					? isNotNull(workstationLeases.payloadRevision)
					: isNull(workstationLeases.payloadRevision),
			),
			set: {
				profileId: workstationLease.profileId,
				orgId: workstationLease.orgId,
				workItemId: workstationLease.workItemId,
				kernelRunId: workstationLease.kernelRunId,
				traceBundleId: workstationLease.traceBundleId,
				status: workstationLease.status,
				...refs,
				updatedAt: workstationLease.updatedAt,
				expiresAt: workstationLease.expiresAt,
				releasedAt: workstationLease.releasedAt,
			},
		});
	// D1 batch is the transaction primitive. The parent workstation must exist
	// in the same atomic unit as the FK-bearing lease claim.
	await db.batch([workstationClaim, leaseClaim]);
	const persistedOwner = (
		await db
			.select({
				payloadRevision: workstationLeases.payloadRevision,
				orgId: workstationLeases.orgId,
				workItemId: workstationLeases.workItemId,
				attemptId: workstationLeases.attemptId,
				workstationId: workstationLeases.workstationId,
			})
			.from(workstationLeases)
			.where(eq(workstationLeases.id, workstationLease.id))
			.limit(1)
	)[0];
	if (
		!persistedOwner ||
		persistedOwner.payloadRevision !== payloadRevision ||
		persistedOwner.orgId !== workstationLease.orgId ||
		persistedOwner.workItemId !== workstationLease.workItemId ||
		persistedOwner.attemptId !== workstationLease.attemptId ||
		persistedOwner.workstationId !== workstationLease.workstationId
	)
		throw new Error("workstation lease owner authority changed");
	const persistedParent = (
		await db
			.select({ orgId: workstations.orgId })
			.from(workstations)
			.where(eq(workstations.id, workstation.id))
			.limit(1)
	)[0];
	if (!persistedParent || persistedParent.orgId !== workstation.orgId)
		throw new Error("workstation parent authority changed");

	// The lease row is the ownership fence for the whole bundle. Do not mutate
	// the shared workstation or child rows until that fence has accepted this
	// exact immutable org/work/attempt tuple.
	await db
		.update(workstations)
		.set({
			profileId: workstation.profileId,
			status: workstation.status,
			seats: workstation.seats,
			capabilities: workstation.capabilities,
			adapters: workstation.adapters,
			artifactRefs: workstation.artifactRefs,
			metadata: workstation.metadata,
			updatedAt: workstation.updatedAt ?? now,
		})
		.where(
			and(
				eq(workstations.id, workstation.id),
				workstation.orgId === null
					? isNull(workstations.orgId)
					: eq(workstations.orgId, workstation.orgId),
			),
		);

	for (const participant of workstationLease.participants) {
		await db
			.insert(workstationParticipants)
			.values({
				id: participant.id,
				leaseId: participant.leaseId,
				orgId: participant.orgId,
				tediId: participant.tediId,
				slug: participant.slug ?? null,
				role: participant.role,
				status: participant.status,
				permissionScopes: participant.permissionScopes,
				joinedAt: participant.joinedAt,
				leftAt: participant.leftAt,
				metadata: participant.metadata,
			})
			.onConflictDoUpdate({
				target: workstationParticipants.id,
				set: {
					leaseId: participant.leaseId,
					orgId: participant.orgId,
					tediId: participant.tediId,
					slug: participant.slug ?? null,
					role: participant.role,
					status: participant.status,
					permissionScopes: participant.permissionScopes,
					leftAt: participant.leftAt,
					metadata: participant.metadata,
				},
			});
	}

	for (const session of workstationLease.sessions) {
		await db
			.insert(workstationSessions)
			.values({
				id: session.id,
				leaseId: session.leaseId,
				orgId: session.orgId,
				participantId: session.participantId,
				kind: session.kind,
				adapter: session.adapter,
				status: session.status,
				sessionKey: session.sessionKey,
				externalId: session.externalId,
				artifactRefs: session.artifactRefs,
				startedAt: session.startedAt,
				endedAt: session.endedAt,
				metadata: session.metadata,
			})
			.onConflictDoUpdate({
				target: workstationSessions.id,
				set: {
					leaseId: session.leaseId,
					orgId: session.orgId,
					participantId: session.participantId,
					kind: session.kind,
					adapter: session.adapter,
					status: session.status,
					sessionKey: session.sessionKey,
					externalId: session.externalId,
					artifactRefs: session.artifactRefs,
					endedAt: session.endedAt,
					metadata: session.metadata,
				},
			});
	}

	// Return the operation-scoped bundle the caller supplied. Re-reading the
	// complete lease after every command made latency and response size grow with
	// the lifetime session count. Historical sessions remain queryable through
	// getWorkstationLeaseBundle's bounded window.
	return payloadRevision
		? { ...bundle, workstationLease: { ...workstationLease, payloadRevision } }
		: bundle;
}
