import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type NewTediOptimizationSignal,
	type OptimizationSignalStatus,
	type TediOptimizationSignal,
	tediOptimizationSignals,
} from "../../schema/tedi-optimization-signals";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

export type { OptimizationSignalStatus };

export async function createOptimizationSignal(
	db: DbClient,
	signal: NewTediOptimizationSignal & TenantScope,
): Promise<TediOptimizationSignal> {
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
