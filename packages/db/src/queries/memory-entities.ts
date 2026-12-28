import {
	type MemoryEntityTables,
	postgresEntityTables,
} from "./memory-entity-tables";
import { memoryEntities } from "../schema-pg/tables/memory";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { and, eq, gt, sql } from "drizzle-orm";
import { containsWords } from "../core-store/pg-sql";
import type { DbClient } from "../client";
import type {
	MemoryEntity,
	MemoryEntityActorType,
	MemoryEntityType,
} from "../schema/memory-entities";

export type MemoryEntityGovernanceErrorReason =
	| "entity_inactive"
	| "entity_not_found"
	| "immutable_mention_conflict"
	| "invalid_operation"
	| "mention_not_found"
	| "no_state_change"
	| "proposal_conflict"
	| "proposal_not_found"
	| "review_conflict"
	| "reviewer_not_independent"
	| "source_fact_not_found"
	| "state_changed"
	| "wrong_org";

export class MemoryEntityGovernanceError extends Error {
	constructor(
		readonly reason: MemoryEntityGovernanceErrorReason,
		message: string,
	) {
		super(message);
		this.name = "MemoryEntityGovernanceError";
	}
}

export interface MemoryEntityActor {
	type: MemoryEntityActorType;
	id: string;
}

export function normalizeMemoryEntitySurface(value: string): string {
	return value
		.normalize("NFKC")
		.trim()
		.replace(/\s+/g, " ")
		.toLocaleLowerCase();
}

export function stableJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableJson(item)).join(",")}]`;
	}
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

export async function createMemoryEntity(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		entityType: MemoryEntityType;
		displayName: string;
		normalizedName?: string;
		now: string;
	} & TenantScope,
	tables: MemoryEntityTables = postgresEntityTables,
): Promise<MemoryEntity> {
	const { memoryEntities } = tables;
	input = { ...input, ...normalizeTenantScope(input) };
	const normalizedName =
		input.normalizedName ?? normalizeMemoryEntitySurface(input.displayName);
	const [created] = await db
		.insert(memoryEntities)
		.values({
			id: input.id,
			organizationId: input.organizationId,
			entityType: input.entityType,
			displayName: input.displayName.trim(),
			normalizedName,
			status: "active",
			version: 0,
			createdAt: input.now,
			updatedAt: input.now,
		})
		.onConflictDoNothing()
		.returning();
	if (created) return created;
	const [existing] = await db
		.select()
		.from(memoryEntities)
		.where(
			and(
				eq(memoryEntities.organizationId, input.organizationId),
				eq(memoryEntities.id, input.id),
			),
		)
		.limit(1);
	if (
		existing &&
		existing.entityType === input.entityType &&
		existing.displayName === input.displayName.trim() &&
		existing.normalizedName === normalizedName
	) {
		return existing;
	}
	throw new MemoryEntityGovernanceError(
		"proposal_conflict",
		"Entity id already identifies a different canonical entity",
	);
}

export async function getMemoryEntity(
	db: DbClient,
	input: { organizationId: string; entityId: string } & TenantScope,
	tables: MemoryEntityTables = postgresEntityTables,
): Promise<MemoryEntity | null> {
	const { memoryEntities } = tables;
	input = { ...input, ...normalizeTenantScope(input) };
	const [row] = await db
		.select()
		.from(memoryEntities)
		.where(
			and(
				eq(memoryEntities.organizationId, input.organizationId),
				eq(memoryEntities.id, input.entityId),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Keyset position for newest-first pages: the last row's timestamp and id. */
export interface MemoryEntityPageCursor {
	at: string;
	id: string;
}

export function clampPageLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(100, Math.trunc(limit ?? 25)));
}

/**
 * Bounded, tenant scoped, in id order so the (organization_id, id) unique index
 * serves both the filter and the order without a sort. `afterId` is the last id
 * of the previous page.
 */
export async function listMemoryEntities(
	db: DbClient,
	input: {
		organizationId: string;
		query?: string;
		entityType?: MemoryEntityType;
		status?: MemoryEntity["status"];
		limit?: number;
		afterId?: string;
	} & TenantScope,
): Promise<{ entities: MemoryEntity[]; nextAfterId: string | null }> {
	input = { ...input, ...normalizeTenantScope(input) };
	const limit = clampPageLimit(input.limit);
	const rows = await db
		.select()
		.from(memoryEntities)
		.where(
			and(
				eq(memoryEntities.organizationId, input.organizationId),
				...(input.query
					? containsWords(
							sql`lower(${memoryEntities.displayName} || ' ' || ${memoryEntities.normalizedName})`,
							input.query,
						)
					: []),
				input.entityType
					? eq(memoryEntities.entityType, input.entityType)
					: undefined,
				input.status ? eq(memoryEntities.status, input.status) : undefined,
				input.afterId ? gt(memoryEntities.id, input.afterId) : undefined,
			),
		)
		.orderBy(memoryEntities.id)
		.limit(limit + 1);
	const entities = rows.slice(0, limit);
	return {
		entities,
		nextAfterId: rows.length > limit ? (entities.at(-1)?.id ?? null) : null,
	};
}
