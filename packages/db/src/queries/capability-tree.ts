import { and, asc, eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	MAX_CAPABILITY_DEPTH,
	type OrgCapability,
	orgCapabilities as d1OrgCapabilities,
} from "../schema/capabilities";
import {
	assertWithinReadLimit,
	CapabilityParentError,
	MAX_CAPABILITY_READ_ROWS,
} from "./capability-errors";

export interface CapabilityTreeNode extends OrgCapability {
	children: CapabilityTreeNode[];
}

/**
 * Depth of a capability (root = 1) by walking the parent chain. Bounded to
 * MAX_CAPABILITY_DEPTH + 1 hops — anything deeper is already corrupt and is
 * reported as a depth violation rather than looping.
 */
export async function capabilityDepth(
	db: DbQueryClient,
	capability: OrgCapability,
): Promise<number> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	let depth = 1;
	let current = capability;
	while (current.parentId) {
		depth += 1;
		if (depth > MAX_CAPABILITY_DEPTH) return depth;
		const rows = await db
			.select()
			.from(orgCapabilities)
			.where(eq(orgCapabilities.id, current.parentId));
		const parent = rows[0];
		if (!parent) break;
		current = parent;
	}
	return depth;
}

/** IDs of the full subtree rooted at `rootId` (including the root), BFS bounded by max depth. */
export async function subtreeIds(
	db: DbQueryClient,
	rootId: string,
): Promise<string[]> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const collected = [rootId];
	let frontier = [rootId];
	for (let level = 1; level < MAX_CAPABILITY_DEPTH + 1; level++) {
		const children = await db
			.select({ id: orgCapabilities.id })
			.from(orgCapabilities)
			.where(anyIds(db, orgCapabilities.parentId, frontier));
		if (children.length === 0) break;
		frontier = children.map((child) => child.id);
		collected.push(...frontier);
	}
	return collected;
}

/** Height of the subtree rooted at `rootId` (leaf = 1). */
export async function subtreeHeight(
	db: DbQueryClient,
	rootId: string,
): Promise<number> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	let height = 1;
	let frontier = [rootId];
	for (let level = 1; level < MAX_CAPABILITY_DEPTH + 1; level++) {
		const children = await db
			.select({ id: orgCapabilities.id })
			.from(orgCapabilities)
			.where(anyIds(db, orgCapabilities.parentId, frontier));
		if (children.length === 0) break;
		height += 1;
		frontier = children.map((child) => child.id);
	}
	return height;
}

export async function assertValidParent(
	db: DbQueryClient,
	organizationId: string,
	parentId: string,
): Promise<OrgCapability> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const rows = await db
		.select()
		.from(orgCapabilities)
		.where(eq(orgCapabilities.id, parentId));
	const parent = rows[0];
	if (!parent) {
		throw new CapabilityParentError(`Parent capability ${parentId} not found`);
	}
	if (parent.organizationId !== organizationId) {
		throw new CapabilityParentError(
			"Parent capability belongs to a different organization",
		);
	}
	if (parent.status !== "active") {
		throw new CapabilityParentError("Parent capability is archived");
	}
	return parent;
}

/**
 * Org-scoped capability tree (active nodes by default). Depth is bounded by
 * the write-side invariant, so assembly is a simple in-memory pass.
 */
export async function getCapabilityTree(
	db: DbQueryClient,
	organizationId: string,
	options?: { includeArchived?: boolean; maxRows?: number },
): Promise<CapabilityTreeNode[]> {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const maxRows = options?.maxRows ?? MAX_CAPABILITY_READ_ROWS;
	const conditions = [eq(orgCapabilities.organizationId, organizationId)];
	if (!options?.includeArchived) {
		conditions.push(eq(orgCapabilities.status, "active"));
	}
	const rows = await db
		.select()
		.from(orgCapabilities)
		.where(and(...conditions))
		.orderBy(asc(orgCapabilities.name))
		.limit(maxRows + 1);
	assertWithinReadLimit(rows, maxRows, "capabilities");

	const nodes = new Map<string, CapabilityTreeNode>();
	for (const row of rows) {
		nodes.set(row.id, { ...row, children: [] });
	}
	const roots: CapabilityTreeNode[] = [];
	for (const node of nodes.values()) {
		const parent = node.parentId ? nodes.get(node.parentId) : undefined;
		if (parent) parent.children.push(node);
		else roots.push(node);
	}
	return roots;
}
