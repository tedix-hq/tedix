import {
	getWorkstationLeaseBundle,
	type WorkstationLeaseRowBundle,
} from "@tedix/db/queries/workstation-lease-bundle";
import {
	sharedLeaseMetadata,
	workstationBundleTables,
} from "@tedix/db/queries/workstation-lease-payload";
import { eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { workstationLeases } from "../schema/workstations";

export type WorkstationReleaseContext = {
	reason?: string | null;
	releasedBySlug?: string | null;
	releasedByTediId?: string | null;
	traceId?: string | null;
};

export type ReleaseWorkstationLeaseResult =
	| {
			alreadyReleased: boolean;
			bundle: WorkstationLeaseRowBundle;
			ok: true;
	  }
	| {
			leaseId: string;
			ok: false;
			reason: "lease_not_found";
	  }
	| {
			expectedOrganizationId: string | null;
			leaseId: string;
			ok: false;
			reason: "organization_mismatch";
	  }
	| {
			leadTediId: string | null;
			leaseId: string;
			ok: false;
			reason: "not_lease_lead";
	  };

export function releaseWorkstationLeaseBundle(
	bundle: WorkstationLeaseRowBundle,
	releaseContext: WorkstationReleaseContext,
	now: string,
): WorkstationLeaseRowBundle {
	const lastRelease = { ...releaseContext, releasedAt: now };
	return {
		workstation: {
			...bundle.workstation,
			metadata: { ...bundle.workstation.metadata, lastRelease },
			status: "archived",
		},
		workstationLease: {
			...bundle.workstationLease,
			metadata: { ...bundle.workstationLease.metadata, lastRelease },
			participants: bundle.workstationLease.participants.map((participant) => ({
				...participant,
				leftAt: now,
				status: "left",
			})),
			releasedAt: now,
			sessions: bundle.workstationLease.sessions.map((session) => ({
				...session,
				endedAt: now,
				status: "archived",
			})),
			status: "released",
			updatedAt: now,
		},
	};
}

/**
 * Release one task-scoped workstation lease and close every participant and
 * session attached to it. Only the lead tedi may release the lease. Repeated
 * calls are idempotent once the caller has already been authorized.
 */
export async function releaseWorkstationLease(
	db: DbClient,
	leaseId: string,
	options: {
		expectedOrganizationId?: string | null;
		now?: string;
		releaseContext: WorkstationReleaseContext;
	},
): Promise<ReleaseWorkstationLeaseResult> {
	const {
		workstations,
		workstationLeases,
		workstationParticipants,
		workstationSessions,
	} = workstationBundleTables(db);
	const existing = await getWorkstationLeaseBundle(db, leaseId);
	if (!existing) {
		return { leaseId, ok: false, reason: "lease_not_found" };
	}
	if (
		options.expectedOrganizationId !== undefined &&
		existing.workstationLease.orgId !== options.expectedOrganizationId
	) {
		return {
			expectedOrganizationId: options.expectedOrganizationId,
			leaseId,
			ok: false,
			reason: "organization_mismatch",
		};
	}
	const leadTediId =
		existing.workstationLease.participants.find(
			(participant) => participant.role === "lead",
		)?.tediId ?? null;
	if (
		!options.releaseContext.releasedByTediId ||
		options.releaseContext.releasedByTediId !== leadTediId
	) {
		return {
			leadTediId,
			leaseId,
			ok: false,
			reason: "not_lease_lead",
		};
	}
	if (existing.workstationLease.status === "released") {
		return { alreadyReleased: true, bundle: existing, ok: true };
	}

	const now = options.now ?? new Date().toISOString();
	const releasedBundle = releaseWorkstationLeaseBundle(
		existing,
		options.releaseContext,
		now,
	);
	await db
		.update(workstationLeases)
		.set({
			metadata: existing.workstationLease.payloadRevision
				? sharedLeaseMetadata(releasedBundle.workstationLease.metadata)
				: releasedBundle.workstationLease.metadata,
			releasedAt: now,
			status: "released",
			updatedAt: now,
		})
		.where(eq(workstationLeases.id, leaseId));
	await db
		.update(workstations)
		.set({
			metadata: releasedBundle.workstation.metadata,
			status: "archived",
			updatedAt: now,
		})
		.where(eq(workstations.id, existing.workstation.id));
	await db
		.update(workstationParticipants)
		.set({ leftAt: now, status: "left" })
		.where(eq(workstationParticipants.leaseId, leaseId));
	await db
		.update(workstationSessions)
		.set({ endedAt: now, status: "archived" })
		.where(eq(workstationSessions.leaseId, leaseId));

	const released = await getWorkstationLeaseBundle(db, leaseId);
	if (!released) {
		throw new Error(`released workstation lease disappeared: ${leaseId}`);
	}
	return { alreadyReleased: false, bundle: released, ok: true };
}

export async function updateWorkstationLeaseBodyGeneration(
	db: DbClient,
	input: {
		leaseId: string;
		generationId: string;
		status: "starting" | "ready" | "failed";
		tokenHash: string;
		tokenExpiresAt: string;
		externalId: string;
		heartbeatAt: string;
		updatedAt: string;
	},
): Promise<void> {
	await db
		.update(workstationLeases)
		.set({
			bodyGenerationId: input.generationId,
			bodyGenerationKind: "workstation",
			bodyGenerationStatus: input.status,
			bodyGenerationTokenHash: input.tokenHash,
			bodyGenerationTokenExpiresAt: input.tokenExpiresAt,
			bodyGenerationExternalId: input.externalId,
			bodyGenerationHeartbeatAt: input.heartbeatAt,
			updatedAt: input.updatedAt,
		})
		.where(eq(workstationLeases.id, input.leaseId));
}
