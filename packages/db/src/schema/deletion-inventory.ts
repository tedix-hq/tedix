import type { DeletionInventorySourceResult } from "@tedix/api-contract/schemas/deletion-inventory";
import {
	integer,
	index,
	primaryKey,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";

/** Each completed source is immutable. Owner IDs survive retirement or removal of the source rows. */
export const deletionInventorySources = sqliteTable(
	"deletion_inventory_sources",
	{
		organizationId: text("organization_id").notNull(),
		ownerKind: text("owner_kind", { enum: ["organization", "tedi"] }).notNull(),
		ownerId: text("owner_id").notNull(),
		operationId: text("operation_id").notNull(),
		version: integer("version").notNull(),
		source: text("source")
			.$type<DeletionInventorySourceResult["source"]>()
			.notNull(),
		status: text("status", { enum: ["recorded", "retryable"] }).notNull(),
		result: text("result", { mode: "json" })
			.$type<DeletionInventorySourceResult>()
			.notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.organizationId,
				table.ownerKind,
				table.ownerId,
				table.operationId,
				table.version,
				table.source,
			],
		}),
	],
);

/** Kept on platform D1 alongside the inventory, independent of core placement. */
export const workspaceDeletionReceipts = sqliteTable(
	"workspace_deletion_receipts",
	{
		organizationId: text("organization_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		operationId: text("operation_id").notNull(),
		completedAt: text("completed_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.organizationId, table.workspaceId] }),
	],
);

export type OrganizationStorageSource =
	| "agent-memory"
	| "r2"
	| "logs-db"
	| "kv";

/** A permanent fence, including while cleanup is incomplete. Never cascade with the owner. */
export const organizationStorageDeletions = sqliteTable(
	"organization_storage_deletions",
	{
		organizationId: text("organization_id").primaryKey(),
		operationId: text("operation_id").notNull(),
		startedAt: text("started_at").notNull(),
	},
);

/** In-flight writes must drain before cleanup can issue a receipt. */
export const organizationStorageWrites = sqliteTable(
	"organization_storage_writes",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		source: text("source").$type<OrganizationStorageSource>().notNull(),
	},
	(table) => [
		index("organization_storage_writes_org_idx").on(table.organizationId),
	],
);

export const organizationStorageReceipts = sqliteTable(
	"organization_storage_receipts",
	{
		organizationId: text("organization_id").notNull(),
		source: text("source").$type<OrganizationStorageSource>().notNull(),
		target: text("target").notNull(),
		completedAt: text("completed_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.organizationId, table.source, table.target] }),
	],
);

/** Retained before KV PUT; hashed keys can be deleted without their original identity tuple. */
export const identityRoutingCacheKeys = sqliteTable(
	"identity_routing_cache_keys",
	{
		organizationId: text("organization_id").notNull(),
		key: text("key").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(table) => [primaryKey({ columns: [table.organizationId, table.key] })],
);
