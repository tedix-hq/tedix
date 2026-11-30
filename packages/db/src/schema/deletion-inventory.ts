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
