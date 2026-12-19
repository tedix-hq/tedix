import { coreTable } from "../../core-store/client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type NewTediOptimizationSignal,
	type OptimizationSignalStatus,
	type TediOptimizationSignal,
	tediOptimizationSignals as d1TediOptimizationSignals,
} from "../../schema/tedi-optimization-signals";

export type { OptimizationSignalStatus };

export async function findOpenOptimizationSignal(
	db: DbClient,
	params: {
		organizationId: string;
		tediId: string;
		type: TediOptimizationSignal["type"];
		domain: string;
		evidenceIncludes?: string[];
	} & TenantScope,
): Promise<TediOptimizationSignal | undefined> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	params = { ...params, ...normalizeTenantScope(params) };
	const candidates = await db
		.select()
		.from(tediOptimizationSignals)
		.where(
			and(
				eq(tediOptimizationSignals.organizationId, params.organizationId),
				eq(tediOptimizationSignals.tediId, params.tediId),
				eq(tediOptimizationSignals.type, params.type),
				eq(tediOptimizationSignals.domain, params.domain),
				sql`${tediOptimizationSignals.status} NOT IN ('completed', 'dismissed')`,
			),
		)
		.orderBy(desc(tediOptimizationSignals.createdAt))
		.limit(25);

	if (!params.evidenceIncludes?.length) {
		return candidates[0];
	}

	return candidates.find((candidate) =>
		params.evidenceIncludes?.every((needle) =>
			candidate.evidence.includes(needle),
		),
	);
}

export async function createOptimizationSignal(
	db: DbClient,
	signal: NewTediOptimizationSignal & TenantScope,
): Promise<TediOptimizationSignal> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	signal = { ...signal, ...normalizeTenantScope(signal) };
	const id = signal.id ?? crypto.randomUUID();
	const [created] = await db
		.insert(tediOptimizationSignals)
		.values({ ...signal, id })
		.returning();
	if (!created) throw new Error(`Failed to create optimization signal: ${id}`);
	return created;
}

export async function listOptimizationSignals(
	db: DbClient,
	tenantScope: TenantScope,
	options?: {
		tediId?: string;
		status?: OptimizationSignalStatus;
		limit?: number;
	},
): Promise<TediOptimizationSignal[]> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [eq(tediOptimizationSignals.organizationId, orgId)];

	if (options?.tediId) {
		conditions.push(eq(tediOptimizationSignals.tediId, options.tediId));
	}
	if (options?.status) {
		conditions.push(eq(tediOptimizationSignals.status, options.status));
	}

	return db
		.select()
		.from(tediOptimizationSignals)
		.where(and(...conditions))
		.orderBy(
			desc(tediOptimizationSignals.roi),
			desc(tediOptimizationSignals.createdAt),
		)
		.limit(options?.limit ?? 50);
}

export async function optimizationSignalExists(
	db: DbClient,
	tenantScope: TenantScope,
	id: string,
): Promise<boolean> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const [signal] = await db
		.select({ id: tediOptimizationSignals.id })
		.from(tediOptimizationSignals)
		.where(
			and(
				eq(tediOptimizationSignals.organizationId, organizationId),
				eq(tediOptimizationSignals.id, id),
			),
		)
		.limit(1);
	return signal !== undefined;
}

export async function updateSignalStatus(
	db: DbClient,
	tenantScope: TenantScope,
	id: string,
	status: OptimizationSignalStatus,
): Promise<boolean> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const now = new Date().toISOString();
	const [updated] = await db
		.update(tediOptimizationSignals)
		.set({
			status,
			...(status === "completed" || status === "dismissed"
				? { resolvedAt: now }
				: {}),
			updatedAt: now,
		})
		.where(
			and(
				eq(tediOptimizationSignals.organizationId, organizationId),
				eq(tediOptimizationSignals.id, id),
				status === "executing"
					? sql`${tediOptimizationSignals.status} NOT IN ('completed', 'dismissed')`
					: undefined,
			),
		)
		.returning({ id: tediOptimizationSignals.id });
	return updated !== undefined;
}

/**
 * Get compiled pattern directives for a tedi — compiled memory.
 * Returns suggestedAction from open/acknowledged compiled_pattern signals.
 */
export async function getCompiledPatterns(
	db: DbClient,
	tenantScope: TenantScope,
	tediId: string,
): Promise<string[]> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const signals = await db
		.select({ suggestedAction: tediOptimizationSignals.suggestedAction })
		.from(tediOptimizationSignals)
		.where(
			and(
				eq(tediOptimizationSignals.organizationId, organizationId),
				and(
					eq(tediOptimizationSignals.tediId, tediId),
					eq(tediOptimizationSignals.type, "compiled_pattern"),
					sql`${tediOptimizationSignals.status} NOT IN ('completed', 'dismissed')`,
				),
			),
		)
		.orderBy(
			desc(tediOptimizationSignals.roi),
			desc(tediOptimizationSignals.createdAt),
		)
		.limit(10);
	const actions = signals
		.map((s) => s.suggestedAction)
		.filter((a): a is string => typeof a === "string" && a.length > 0);
	return [...new Set(actions)];
}

export async function getOptimizationBacklog(
	db: DbClient,
	tenantScope: TenantScope,
	options?: { tediId?: string; limit?: number },
): Promise<TediOptimizationSignal[]> {
	const tediOptimizationSignals = coreTable(db, d1TediOptimizationSignals);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(tediOptimizationSignals.organizationId, orgId),
		sql`${tediOptimizationSignals.status} NOT IN ('completed', 'dismissed')`,
	];

	if (options?.tediId) {
		conditions.push(eq(tediOptimizationSignals.tediId, options.tediId));
	}

	return db
		.select()
		.from(tediOptimizationSignals)
		.where(and(...conditions))
		.orderBy(
			desc(tediOptimizationSignals.roi),
			desc(tediOptimizationSignals.createdAt),
		)
		.limit(options?.limit ?? 50);
}
