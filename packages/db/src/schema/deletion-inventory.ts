import type { DeletionInventorySourceResult } from "@tedix/api-contract/schemas/deletion-inventory";
import {
	integer,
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
