/**
 * Workstation schemas
 *
 * A workstation is a leased OS/process environment that a durable tedi joins
 * for an episode or project. Runtime bodies remain internal adapters.
 * Non-OS work such as support, marketing, research, and ops should be modeled
 * as native tedi capabilities, skills, policies, MCP apps, and workflows.
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";
import {
	getWorkstationProfile,
	WorkstationAdapterSchema,
	WorkstationCapabilitySchema,
	type WorkstationProfileId,
	WorkstationProfileIdSchema,
} from "./workstation-profile";

export const WORKSTATION_SEAT_ROLE_VALUES = [
	"lead",
	"collaborator",
	"operator",
	"reviewer",
	"specialist",
] as const;
export const WorkstationSeatRoleSchema = z.enum(WORKSTATION_SEAT_ROLE_VALUES);
export type WorkstationSeatRole = z.infer<typeof WorkstationSeatRoleSchema>;

export const WORKSTATION_STATUS_VALUES = [
	"planned",
	"provisioning",
	"ready",
	"degraded",
	"blocked",
	"archived",
] as const;
export const WorkstationStatusSchema = z.enum(WORKSTATION_STATUS_VALUES);
export type WorkstationStatus = z.infer<typeof WorkstationStatusSchema>;

export const WORKSTATION_LEASE_STATUS_VALUES = [
	"requested",
	"provisioning",
	"active",
	"degraded",
	"blocked",
	"releasing",
	"released",
	"expired",
] as const;
export const WorkstationLeaseStatusSchema = z.enum(
	WORKSTATION_LEASE_STATUS_VALUES,
);
export type WorkstationLeaseStatus = z.infer<
	typeof WorkstationLeaseStatusSchema
>;

export const WORKSTATION_PARTICIPANT_STATUS_VALUES = [
	"invited",
	"active",
	"paused",
	"left",
	"removed",
] as const;
export const WorkstationParticipantStatusSchema = z.enum(
	WORKSTATION_PARTICIPANT_STATUS_VALUES,
);
export type WorkstationParticipantStatus = z.infer<
	typeof WorkstationParticipantStatusSchema
>;

export const WORKSTATION_SESSION_KIND_VALUES = [
	"chat",
	"codemode",
	"shell",
	"test-runner",
	"codex",
	"claude",
	"browser",
	"workflow",
	"dev-server",
	"mcp",
] as const;
export const WorkstationSessionKindSchema = z.enum(
	WORKSTATION_SESSION_KIND_VALUES,
);
export type WorkstationSessionKind = z.infer<
	typeof WorkstationSessionKindSchema
>;

export const WORKSTATION_OPERATION_LOCK_VALUES = [
	"package_install",
	"migration",
	"deploy",
	"branch_push",
	"dependency_cache",
] as const;
export const WorkstationOperationLockSchema = z.enum(
	WORKSTATION_OPERATION_LOCK_VALUES,
);
export type WorkstationOperationLock = z.infer<
	typeof WorkstationOperationLockSchema
>;

const JsonRecordSchema = z.record(z.string(), JsonValueSchema);

export const WorkstationSeatSchema = z.object({
	tediId: z.string(),
	slug: z.string().optional(),
	role: WorkstationSeatRoleSchema.default("collaborator"),
	permissionScopes: z.array(z.string()).default([]),
});
export type WorkstationSeat = z.infer<typeof WorkstationSeatSchema>;

export const WorkstationSchema = z.object({
	id: z.string(),
	profileId: WorkstationProfileIdSchema,
	organizationId: z.string().nullable(),
	status: WorkstationStatusSchema,
	seats: z.array(WorkstationSeatSchema).min(1),
	capabilities: z.array(WorkstationCapabilitySchema).min(1),
	adapters: z.array(WorkstationAdapterSchema).min(1),
	artifactRefs: z.array(z.string()).default([]),
	metadata: JsonRecordSchema.default({}),
});
export type Workstation = z.infer<typeof WorkstationSchema>;

export const WorkstationParticipantSchema = z.object({
	id: z.string(),
	leaseId: z.string(),
	organizationId: z.string().nullable(),
	tediId: z.string(),
	slug: z.string().optional(),
	role: WorkstationSeatRoleSchema.default("collaborator"),
	status: WorkstationParticipantStatusSchema.default("active"),
	permissionScopes: z.array(z.string()).default([]),
	joinedAt: z.string(),
	leftAt: z.string().nullable().default(null),
	metadata: JsonRecordSchema.default({}),
});
export type WorkstationParticipant = z.infer<
	typeof WorkstationParticipantSchema
>;

export const WorkstationSessionSchema = z.object({
	id: z.string(),
	leaseId: z.string(),
	organizationId: z.string().nullable(),
	participantId: z.string().nullable().default(null),
	kind: WorkstationSessionKindSchema,
	adapter: WorkstationAdapterSchema,
	status: WorkstationStatusSchema,
	sessionKey: z.string().nullable().default(null),
	externalId: z.string().nullable().default(null),
	artifactRefs: z.array(z.string()).default([]),
	startedAt: z.string(),
	endedAt: z.string().nullable().default(null),
	metadata: JsonRecordSchema.default({}),
});
export type WorkstationSession = z.infer<typeof WorkstationSessionSchema>;

export const WorkstationLeaseSchema = z.object({
	id: z.string(),
	workstationId: z.string(),
	profileId: WorkstationProfileIdSchema,
	organizationId: z.string().nullable(),
	workItemId: z.string().nullable().default(null),
	attemptId: z
		.string()
		.nullable()
		.optional()
		.describe("Absent on leases created before governed attempt binding."),
	bodyGenerationId: z.string().nullable().optional(),
	repositoryPath: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Present only after a governed repository preparation binds immutable authority.",
		),
	repoStartSha: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Present only after the repository checkout has been prepared and bound.",
		),
	preparedStartSha: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Present only after a fresh native preparation is durably bound.",
		),
	kernelRunId: z.string().nullable().default(null),
	traceBundleId: z.string().nullable().default(null),
	status: WorkstationLeaseStatusSchema,
	capabilities: z.array(WorkstationCapabilitySchema).min(1),
	adapters: z.array(WorkstationAdapterSchema).min(1),
	participants: z.array(WorkstationParticipantSchema).default([]),
	sessions: z.array(WorkstationSessionSchema).default([]),
	approvalIds: z.array(z.string()).default([]),
	artifactRefs: z.array(z.string()).default([]),
	createdAt: z.string(),
	updatedAt: z.string(),
	expiresAt: z.string().nullable().default(null),
	releasedAt: z.string().nullable().default(null),
	metadata: JsonRecordSchema.default({}),
});
export type WorkstationLease = z.infer<typeof WorkstationLeaseSchema>;

function slugPart(value: string | null | undefined): string {
	return (
		(value || "global")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 64) || "global"
	);
}

export function createWorkstationEpisodeIds(input: {
	executionKey?: string | null;
	organizationId?: string | null;
	profileId: WorkstationProfileId;
	slug?: string | null;
	tediId: string;
}): { leaseId: string; workstationId: string } {
	const baseWorkstationId = `ws_${input.profileId}_${slugPart(
		input.organizationId,
	)}_${slugPart(input.slug ?? input.tediId)}`;
	const executionPart = input.executionKey
		? slugPart(input.executionKey).slice(0, 48)
		: null;
	const workstationId = executionPart
		? `${baseWorkstationId}_episode_${executionPart}`
		: baseWorkstationId;
	return {
		leaseId: workstationId.replace(/^ws_/, "wl_"),
		workstationId,
	};
}

export function createWorkstationSnapshot(input: {
	artifactRefs?: string[];
	metadata?: Record<string, unknown>;
	organizationId?: string | null;
	profileId: WorkstationProfileId;
	seats: WorkstationSeat[];
	status?: WorkstationStatus;
	workstationId?: string;
}): Workstation {
	const profile = getWorkstationProfile(input.profileId);
	const firstSeat = input.seats[0];
	const id =
		input.workstationId ??
		`ws_${profile.id}_${slugPart(input.organizationId)}_${slugPart(
			firstSeat?.slug ?? firstSeat?.tediId,
		)}`;
	return WorkstationSchema.parse({
		id,
		profileId: profile.id,
		organizationId: input.organizationId ?? null,
		status: input.status ?? "planned",
		seats: input.seats,
		capabilities: profile.capabilities,
		adapters: profile.defaultAdapters,
		artifactRefs: input.artifactRefs ?? [],
		metadata: input.metadata ?? {},
	});
}

export function createWorkstationLease(input: {
	artifactRefs?: string[];
	approvalIds?: string[];
	createdAt?: string;
	expiresAt?: string | null;
	kernelRunId?: string | null;
	leaseId?: string;
	metadata?: Record<string, unknown>;
	organizationId?: string | null;
	profileId: WorkstationProfileId;
	sessions?: Array<
		Omit<WorkstationSession, "leaseId" | "organizationId" | "startedAt"> &
			Partial<
				Pick<WorkstationSession, "leaseId" | "organizationId" | "startedAt">
			>
	>;
	status?: WorkstationLeaseStatus;
	traceBundleId?: string | null;
	workItemId?: string | null;
	workstationId?: string;
	seats: WorkstationSeat[];
	updatedAt?: string;
}): WorkstationLease {
	const createdAt = input.createdAt ?? new Date().toISOString();
	const workstation = createWorkstationSnapshot({
		artifactRefs: input.artifactRefs,
		metadata: input.metadata,
		organizationId: input.organizationId,
		profileId: input.profileId,
		seats: input.seats,
		status:
			input.status === "active"
				? "ready"
				: input.status === "requested"
					? "planned"
					: input.status === "releasing" ||
						  input.status === "released" ||
						  input.status === "expired"
						? "archived"
						: input.status,
		workstationId: input.workstationId,
	});
	const leaseId = input.leaseId ?? workstation.id.replace(/^ws_/, "wl_");
	const participants = input.seats.map((seat, index) =>
		WorkstationParticipantSchema.parse({
			id: `${leaseId}_participant_${slugPart(seat.slug ?? seat.tediId)}`,
			leaseId,
			organizationId: input.organizationId ?? null,
			tediId: seat.tediId,
			slug: seat.slug,
			role: seat.role,
			status: "active",
			permissionScopes: seat.permissionScopes,
			joinedAt: createdAt,
			metadata: { seatIndex: index },
		}),
	);
	const sessions = (input.sessions ?? []).map((session) =>
		WorkstationSessionSchema.parse({
			...session,
			leaseId,
			organizationId: input.organizationId ?? null,
			startedAt: session.startedAt ?? createdAt,
		}),
	);

	return WorkstationLeaseSchema.parse({
		id: leaseId,
		workstationId: workstation.id,
		profileId: workstation.profileId,
		organizationId: workstation.organizationId,
		workItemId: input.workItemId ?? null,
		kernelRunId: input.kernelRunId ?? null,
		traceBundleId: input.traceBundleId ?? null,
		status: input.status ?? "requested",
		capabilities: workstation.capabilities,
		adapters: workstation.adapters,
		participants,
		sessions,
		approvalIds: input.approvalIds ?? [],
		artifactRefs: input.artifactRefs ?? [],
		createdAt,
		updatedAt: input.updatedAt ?? createdAt,
		expiresAt: input.expiresAt ?? null,
		metadata: input.metadata ?? {},
	});
}
