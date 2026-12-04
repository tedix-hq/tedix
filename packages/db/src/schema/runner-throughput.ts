import type { RunnerThroughputSnapshot } from "@tedix/api-contract/schemas/runner-throughput";
import {
	integer,
	primaryKey,
	sqliteTable,
	text,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const runnerThroughput = sqliteTable(
	"runner_throughput",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		machineName: text("machine_name").notNull(),
		hour: integer("hour", { mode: "timestamp_ms" }).notNull(),
		sourceId: text("source_id").notNull(),
		revision: integer("revision").notNull(),
		snapshot: text("snapshot", { mode: "json" })
			.$type<Omit<RunnerThroughputSnapshot, "hour" | "revision">>()
			.notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.organizationId,
				table.machineName,
				table.hour,
				table.sourceId,
			],
		}),
	],
);
