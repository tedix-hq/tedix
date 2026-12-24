/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

import type { DbClient } from "../../client";
import {
	type MemoryDomain,
	memoryDomains,
	type NewMemoryDomain,
} from "../../schema/memory-facts";

export async function getDomainByName(
	db: DbClient,
	tenantScope: TenantScope,
	name: string,
): Promise<MemoryDomain | undefined> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db.query.memoryDomains.findFirst({
		where: { organizationId: orgId, name },
	});
}

export async function getOrCreateDomain(
	db: DbClient,
	tenantScope: TenantScope,
	name: string,
	description?: string,
): Promise<MemoryDomain> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const existing = await getDomainByName(db, tenantScope, name);
	if (existing) return existing;
	return createDomain(db, {
		workspaceId: tenantScope.workspaceId,
		id: crypto.randomUUID(),
		organizationId: orgId,
		name,
		description: description ?? null,
	});
}

async function createDomain(
	db: DbClient,
	domain: NewMemoryDomain & TenantScope,
): Promise<MemoryDomain> {
	domain = { ...domain, ...normalizeTenantScope(domain) };
	const [created] = await db.insert(memoryDomains).values(domain).returning();
	if (!created) throw new Error(`Failed to create domain: ${domain.id}`);
	return created;
}
