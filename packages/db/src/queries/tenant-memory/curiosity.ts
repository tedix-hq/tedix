import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type CuriositySource,
	type CuriosityStatus,
	type NewTediCuriosityItem,
	type TediCuriosityItem,
	tediCuriosityQueue,
} from "../../schema/tedi-curiosity-queue";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

export type { CuriositySource, CuriosityStatus };

export async function createCuriosityItem(
	db: DbClient,
	item: NewTediCuriosityItem & TenantScope,
): Promise<TediCuriosityItem> {
	item = { ...item, ...normalizeTenantScope(item) };
	const id = item.id ?? crypto.randomUUID();
	const [created] = await db
		.insert(tediCuriosityQueue)
		.values({ ...item, id })
		.returning();
	if (!created) throw new Error(`Failed to create curiosity item: ${id}`);
	return created;
}

export async function listCuriosityQueue(
	db: DbClient,
	tenantScope: TenantScope,
	options?: { tediId?: string; status?: CuriosityStatus; limit?: number },
): Promise<TediCuriosityItem[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [eq(tediCuriosityQueue.organizationId, orgId)];

	if (options?.tediId) {
		conditions.push(eq(tediCuriosityQueue.tediId, options.tediId));
	}
	if (options?.status) {
		conditions.push(eq(tediCuriosityQueue.status, options.status));
	}

	return db
		.select()
		.from(tediCuriosityQueue)
		.where(and(...conditions))
		.orderBy(
			desc(tediCuriosityQueue.priority),
			desc(tediCuriosityQueue.createdAt),
		)
		.limit(options?.limit ?? 50);
}

// ============================================================================
// Extended Health
// ============================================================================
