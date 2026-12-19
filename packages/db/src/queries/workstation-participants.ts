import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	getWorkstationLeaseBundle,
	upsertWorkstationLeaseBundle,
	type WorkstationLeaseRowBundle,
} from "@tedix/db/queries/workstation-lease-bundle";
import type { WorkstationProfileId } from "@tedix/db/queries/workstations";
import type { DbClient } from "../client";
import type {
	WorkstationParticipantRow,
	WorkstationRow,
} from "../schema/workstations";

type WorkstationSeatRole = WorkstationParticipantRow["role"];
type WorkstationSeat = WorkstationRow["seats"][number];

/**
 * A participant seat to add to a workstation lease (join contract input).
 */
export type WorkstationJoinSeat = {
	tediId: string;
	role?: WorkstationSeatRole;
	slug?: string;
	permissionScopes?: string[];
};

export type WorkstationJoinContext = {
	joinedBySlug?: string | null;
	joinedByTediId?: string | null;
	kernelRunId?: string | null;
	traceBundleId?: string | null;
	traceId?: string | null;
	workItemId?: string | null;
};

function participantSlugPart(value: string | null | undefined): string {
	return (
		(value || "global")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 64) || "global"
	);
}

/**
 * Build a stable participant id for a seat on a lease. Matches the id scheme
 * `createWorkstationLease` uses (`{leaseId}_participant_{slug-or-tedi}`) so the
 * same tedi resolves to the same row whether it was seated at request time or
 * appended later via `join_workstation`.
 */
function participantIdForSeat(
	leaseId: string,
	seat: WorkstationJoinSeat,
): string {
	return `${leaseId}_participant_${participantSlugPart(seat.slug ?? seat.tediId)}`;
}

/**
 * Append participant seats to an existing lease bundle in memory (idempotent on
 * tediId — an existing participant for the same tedi is left untouched, not
 * duplicated; a left or removed one is set back to active). Pure: callers persist the returned bundle via
 * `upsertWorkstationLeaseBundle`. Returns the merged bundle plus the list of
 * tediIds that were newly added (empty when every seat was already present).
 */
export function appendParticipantsToLeaseBundle(
	bundle: WorkstationLeaseRowBundle,
	seats: WorkstationJoinSeat[],
	options: { joinContext?: WorkstationJoinContext; now?: string } = {},
): { bundle: WorkstationLeaseRowBundle; added: string[] } {
	const now = options.now ?? new Date().toISOString();
	const lease = bundle.workstationLease;
	const existingByTedi = new Map(
		lease.participants.map((participant) => [participant.tediId, participant]),
	);
	const participants = [...lease.participants];
	const added: string[] = [];
	let nextIndex = participants.length;

	for (const seat of seats) {
		if (!seat.tediId) continue;
		const existing = existingByTedi.get(seat.tediId);
		if (existing) {
			if (existing.status !== "left" && existing.status !== "removed") continue;
			const rejoined: WorkstationParticipantRow = {
				...existing,
				status: "active",
				joinedAt: now,
				leftAt: null,
			};
			participants[participants.indexOf(existing)] = rejoined;
			existingByTedi.set(seat.tediId, rejoined);
			added.push(seat.tediId);
			continue;
		}
		const participant: WorkstationParticipantRow = {
			id: participantIdForSeat(lease.id, seat),
			leaseId: lease.id,
			orgId: lease.orgId,
			tediId: seat.tediId,
			slug: seat.slug ?? null,
			role: seat.role ?? "collaborator",
			status: "active",
			permissionScopes: seat.permissionScopes ?? [],
			joinedAt: now,
			leftAt: null,
			metadata: {
				seatIndex: nextIndex,
				...joinContextMetadata(options.joinContext),
			},
		};
		participants.push(participant);
		existingByTedi.set(seat.tediId, participant);
		added.push(seat.tediId);
		nextIndex += 1;
	}

	if (added.length === 0) {
		return { bundle, added };
	}

	return {
		bundle: {
			workstation: {
				...bundle.workstation,
				seats: participantsToSeats(participants),
			},
			workstationLease: {
				...lease,
				participants,
				metadata: joinLeaseMetadata(lease.metadata, seats, added, now, options),
				updatedAt: now,
			},
		},
		added,
	};
}

function participantsToSeats(
	participants: WorkstationParticipantRow[],
): WorkstationSeat[] {
	return participants.map((participant) => ({
		permissionScopes: participant.permissionScopes,
		role: participant.role,
		slug: participant.slug ?? undefined,
		tediId: participant.tediId,
	}));
}

function joinContextMetadata(
	context: WorkstationJoinContext | undefined,
): Record<string, JsonValue> {
	return {
		...(context?.joinedByTediId
			? { joinedByTediId: context.joinedByTediId }
			: {}),
		...(context?.joinedBySlug ? { joinedBySlug: context.joinedBySlug } : {}),
		...(context?.kernelRunId ? { kernelRunId: context.kernelRunId } : {}),
		...(context?.traceBundleId ? { traceBundleId: context.traceBundleId } : {}),
		...(context?.traceId ? { traceId: context.traceId } : {}),
		...(context?.workItemId ? { workItemId: context.workItemId } : {}),
	};
}

function joinLeaseMetadata(
	metadata: Record<string, JsonValue>,
	seats: WorkstationJoinSeat[],
	added: string[],
	joinedAt: string,
	options: { joinContext?: WorkstationJoinContext },
): Record<string, JsonValue> {
	const event = {
		...joinContextMetadata(options.joinContext),
		addedTediIds: added,
		joinedAt,
		requestedTediIds: seats
			.map((seat) => seat.tediId)
			.filter((tediId): tediId is string => Boolean(tediId)),
	};
	const previousEvents = Array.isArray(metadata.participantJoinEvents)
		? metadata.participantJoinEvents.filter(
				(value): value is Record<string, JsonValue> =>
					Boolean(value) && typeof value === "object" && !Array.isArray(value),
			)
		: [];
	return {
		...metadata,
		collaborationMode: "collaborative",
		lastParticipantJoin: event,
		participantJoinEvents: [...previousEvents, event].slice(-25),
	};
}

/**
 * Result of a `join_workstation` lease mutation. `lease not found` is returned
 * as structured evidence rather than a throw so the tool surface can report it.
 */
export type JoinWorkstationLeaseResult =
	| {
			ok: true;
			added: string[];
			bundle: WorkstationLeaseRowBundle;
	  }
	| {
			ok: false;
			reason: "lease_not_found";
			leaseId: string;
	  }
	| {
			ok: false;
			leadTediId: string | null;
			leaseId: string;
			reason: "not_lease_lead";
	  }
	| {
			ok: false;
			actualOrganizationId: string | null;
			expectedOrganizationId: string | null;
			leaseId: string;
			reason: "organization_mismatch";
	  }
	| {
			ok: false;
			actualProfileId: WorkstationProfileId;
			expectedProfileId: WorkstationProfileId;
			leaseId: string;
			reason: "profile_mismatch";
	  };

/**
 * Append one or more participant seats to an EXISTING persisted lease.
 * Idempotent on tediId. Returns structured `lease_not_found` evidence when the
 * lease (or its workstation row) is not persisted — never throws for a missing
 * lease.
 */
export async function joinWorkstationLease(
	db: DbClient,
	leaseId: string,
	seats: WorkstationJoinSeat[],
	options: {
		expectedOrganizationId?: string | null;
		expectedProfileId?: WorkstationProfileId;
		joinContext?: WorkstationJoinContext;
		now?: string;
	} = {},
): Promise<JoinWorkstationLeaseResult> {
	const existing = await getWorkstationLeaseBundle(db, leaseId);
	if (!existing) {
		return { ok: false, reason: "lease_not_found", leaseId };
	}
	if (
		options.expectedOrganizationId !== undefined &&
		existing.workstationLease.orgId !== options.expectedOrganizationId
	) {
		return {
			ok: false,
			actualOrganizationId: existing.workstationLease.orgId,
			expectedOrganizationId: options.expectedOrganizationId,
			leaseId,
			reason: "organization_mismatch",
		};
	}
	const leadTediId =
		existing.workstationLease.participants.find(
			(participant) =>
				participant.role === "lead" && participant.status === "active",
		)?.tediId ?? null;
	if (
		!options.joinContext?.joinedByTediId ||
		options.joinContext.joinedByTediId !== leadTediId
	) {
		return {
			ok: false,
			leadTediId,
			leaseId,
			reason: "not_lease_lead",
		};
	}
	if (
		options.expectedProfileId &&
		existing.workstationLease.profileId !== options.expectedProfileId
	) {
		return {
			ok: false,
			actualProfileId: existing.workstationLease.profileId,
			expectedProfileId: options.expectedProfileId,
			leaseId,
			reason: "profile_mismatch",
		};
	}
	const { bundle: merged, added } = appendParticipantsToLeaseBundle(
		existing,
		seats,
		{ joinContext: options.joinContext, now: options.now },
	);
	if (added.length === 0) {
		// Every seat already present — nothing to persist; return the snapshot.
		return { ok: true, added, bundle: existing };
	}
	const persisted = await upsertWorkstationLeaseBundle(db, merged);
	return { ok: true, added, bundle: persisted };
}
