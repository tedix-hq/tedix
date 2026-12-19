import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { NewMemoryFact } from "@tedix/db/schema/memory-facts";

export type MemoryScope = "org" | "tedi" | "kernel" | "session" | "graph";

export type MemoryUsePolicy =
	| "can_use_as_instruction"
	| "can_use_as_evidence"
	| "requires_user_confirmation"
	| "do_not_inject_automatically";

export type MemoryReviewStatus =
	| "pending"
	| "confirmed"
	| "evidence_only"
	| "restricted"
	| "stale"
	| "disputed"
	| "rejected"
	| "superseded";

export type Priority = "core" | "active" | "background";

export type Visibility = "private" | "shared" | "org";

export function objectRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function resolveMemoryFactReviewUpdates(
	input: {
		reviewStatus?: MemoryReviewStatus;
		usePolicy?: MemoryUsePolicy;
		priority?: Priority;
		visibility?: Visibility;
		topicKey?: string;
		archived?: boolean;
		reason?: string;
	},
	options: {
		now: string;
		existingMetadata?: Record<string, unknown> | null;
		reviewerTediId?: string | null;
		reviewerAuthType?: BaseContext["authType"] | null;
	},
): Partial<NewMemoryFact> {
	const updates: Partial<NewMemoryFact> = {};
	if (input.reviewStatus !== undefined)
		updates.reviewStatus = input.reviewStatus;
	if (input.usePolicy !== undefined) updates.usePolicy = input.usePolicy;
	if (input.priority !== undefined) updates.priority = input.priority;
	if (input.visibility !== undefined) updates.visibility = input.visibility;
	if (input.topicKey !== undefined) updates.topicKey = input.topicKey;
	if (input.archived !== undefined) {
		updates.archivedAt = input.archived ? options.now : null;
	}
	if (input.reviewStatus === "rejected") {
		updates.usePolicy ??= "do_not_inject_automatically";
		updates.priority ??= "background";
	}
	if (input.reviewStatus === "confirmed") {
		updates.status = "active";
		updates.lastVerifiedAt = options.now;
	}
	const metadata = objectRecord(options.existingMetadata);
	const memoryLifecycle = objectRecord(metadata.memoryLifecycle);
	updates.metadata = {
		...metadata,
		memoryLifecycle: {
			...memoryLifecycle,
			lastReview: {
				reviewedAt: options.now,
				...(options.reviewerTediId
					? {
							reviewerTediId: options.reviewerTediId,
						}
					: {}),
				...(options.reviewerAuthType
					? {
							reviewerAuthType: options.reviewerAuthType,
						}
					: {}),
				...(input.reviewStatus
					? {
							reviewStatus: input.reviewStatus,
						}
					: {}),
				...(input.usePolicy
					? {
							usePolicy: input.usePolicy,
						}
					: {}),
				...(input.priority
					? {
							priority: input.priority,
						}
					: {}),
				...(input.visibility
					? {
							visibility: input.visibility,
						}
					: {}),
				...(input.topicKey
					? {
							topicKey: input.topicKey,
						}
					: {}),
				...(input.archived !== undefined
					? {
							archived: input.archived,
						}
					: {}),
				...(input.reason
					? {
							reason: input.reason,
						}
					: {}),
			},
		},
	};
	return updates;
}

export const MEMORY_SCOPES = new Set<MemoryScope>([
	"org",
	"tedi",
	"kernel",
	"session",
	"graph",
]);

export const MEMORY_USE_POLICIES = new Set<MemoryUsePolicy>([
	"can_use_as_instruction",
	"can_use_as_evidence",
	"requires_user_confirmation",
	"do_not_inject_automatically",
]);

export const MEMORY_REVIEW_STATUSES = new Set<MemoryReviewStatus>([
	"pending",
	"confirmed",
	"evidence_only",
	"restricted",
	"stale",
	"disputed",
	"rejected",
	"superseded",
]);

export function metadataString(
	metadata: Record<string, unknown> | null | undefined,
	key: string,
): string | null {
	const value = metadata?.[key];
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

export function resolveMemoryScope(input: {
	memoryScope?: string;
	tediId?: string;
	metadata?: Record<string, unknown>;
}): MemoryScope {
	const raw =
		input.memoryScope ??
		metadataString(input.metadata, "memoryScope") ??
		metadataString(input.metadata, "scope");
	return raw && MEMORY_SCOPES.has(raw as MemoryScope)
		? (raw as MemoryScope)
		: input.tediId
			? "tedi"
			: "org";
}

export function resolveMemoryFactOwnership(input: {
	memoryScope: MemoryScope;
	inputTediId?: string | null;
	contextTediId?: string | null;
	forwardedTediId?: string | null;
	visibility?: string | null;
}): {
	tediId: string | null;
	visibility: "private" | "shared" | "org";
} {
	const tediId =
		input.inputTediId ?? input.contextTediId ?? input.forwardedTediId ?? null;
	if (input.memoryScope === "org") {
		return {
			tediId: null,
			visibility: (input.visibility as "private" | "shared" | "org") ?? "org",
		};
	}
	if (input.memoryScope === "tedi" && !tediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"tedi-scoped memory requires a tediId or authenticated tedi context",
		);
	}
	return {
		tediId,
		visibility:
			(input.visibility as "private" | "shared" | "org" | undefined) ??
			(tediId ? "private" : input.memoryScope === "graph" ? "private" : "org"),
	};
}

export function resolveUsePolicy(
	input: {
		usePolicy?: string;
		metadata?: Record<string, unknown>;
	},
	memoryScope: MemoryScope,
): MemoryUsePolicy {
	const raw =
		input.usePolicy ??
		metadataString(input.metadata, "usePolicy") ??
		metadataString(input.metadata, "usagePolicy");
	if (raw && MEMORY_USE_POLICIES.has(raw as MemoryUsePolicy)) {
		return raw as MemoryUsePolicy;
	}
	return memoryScope === "graph"
		? "do_not_inject_automatically"
		: "can_use_as_evidence";
}

export function resolveReviewStatus(input: {
	reviewStatus?: string;
	metadata?: Record<string, unknown>;
	memoryScope: MemoryScope;
	usePolicy: MemoryUsePolicy;
}): MemoryReviewStatus {
	const raw =
		input.reviewStatus ??
		metadataString(input.metadata, "reviewStatus") ??
		metadataString(input.metadata, "validationStatus");
	if (raw && MEMORY_REVIEW_STATUSES.has(raw as MemoryReviewStatus)) {
		return raw as MemoryReviewStatus;
	}
	if (
		input.memoryScope === "graph" ||
		input.usePolicy === "do_not_inject_automatically"
	) {
		return "evidence_only";
	}
	return "pending";
}

export function deriveTopicKey(
	input: {
		topicKey?: string;
		metadata?: Record<string, unknown>;
	},
	orgId: string,
): string | null {
	const explicit =
		input.topicKey ??
		metadataString(input.metadata, "topicKey") ??
		metadataString(input.metadata, "stateKey");
	if (explicit) return explicit;
	const orgSlug = metadataString(input.metadata, "orgSlug") ?? orgId;
	const connectorSlug =
		metadataString(input.metadata, "connectorSlug") ??
		metadataString(input.metadata, "appSlug");
	const stateKind =
		metadataString(input.metadata, "stateKind") ??
		metadataString(input.metadata, "stateType");
	if (connectorSlug && stateKind) {
		return `org:${orgSlug}.connector.${connectorSlug}.${stateKind}`;
	}
	const gatewaySlug = metadataString(input.metadata, "gatewaySlug");
	if (gatewaySlug && stateKind) {
		return `org:${orgSlug}.mcp_gateway.${gatewaySlug}.${stateKind}`;
	}
	const cmsCollection = metadataString(input.metadata, "cmsCollection");
	if (cmsCollection && stateKind) {
		return `org:${orgSlug}.cms.${cmsCollection}.${stateKind}`;
	}
	const entityType = metadataString(input.metadata, "entityType");
	const entityName = metadataString(input.metadata, "entityName");
	if (entityType && entityName) {
		const normalized = entityName.toLowerCase().trim().replace(/\s+/g, "-");
		return `entity:${entityType}:${normalized}`;
	}
	return null;
}
