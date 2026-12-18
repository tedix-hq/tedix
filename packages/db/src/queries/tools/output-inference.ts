import {
	inferOutputSchema,
	mergeOutputSchemas,
	INFERRED_SCHEMA_PROVENANCE,
} from "@tedix/api-contract/utils/output-schema-inference";
import { and, eq, exists, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { apps as schemaApps } from "../../schema/apps";
import { appTools as schemaAppTools } from "../../schema/tools";

/** Public catalog samples must never be inferred for sensitive installed rows. */
export async function inferCatalogToolOutputSchemas(
	db: DbClient,
	catalogAppId: string,
	toolName: string,
	sample: () => unknown,
): Promise<number> {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const rows = await db
		.select({ id: appTools.id, outputSchema: appTools.outputSchema })
		.from(appTools)
		.innerJoin(apps, eq(appTools.appId, apps.id))
		.where(
			and(
				eq(apps.catalogAppId, catalogAppId),
				eq(appTools.toolId, toolName),
				eq(appTools.sensitiveData, false),
				sql`${jsonRead(db, appTools.config, ["transport"])} = 'mcp'`,
				sql`${jsonRead(db, appTools.config, ["mcpServerId"])} = ${catalogAppId}`,
				sql`${jsonRead(db, appTools.config, ["mcpToolName"])} = ${toolName}`,
				sql`(${appTools.outputSchema} IS NULL OR ${jsonRead(db, appTools.outputSchema, ["x-tedix-provenance"])} = 'inferred')`,
			),
		);
	if (!rows.length) return 0;
	const inferred = inferOutputSchema(sample());
	const now = new Date().toISOString();
	const updates = rows.map((row) => {
		const previous = row.outputSchema
			? Object.fromEntries(
					Object.entries(row.outputSchema).filter(
						([key]) => key !== INFERRED_SCHEMA_PROVENANCE,
					),
				)
			: undefined;
		const schema = {
			...mergeOutputSchemas(previous, inferred),
			[INFERRED_SCHEMA_PROVENANCE]: "inferred",
		};
		return { id: row.id, previous: row.outputSchema, schema };
	});
	const payload = JSON.stringify(updates);
	const value = sql`input.value`;
	const previous = jsonRead(db, value, ["previous"], "json");
	const candidates = db.$with("candidate").as(
		db
			.select({
				id: sql<string>`${jsonRead(db, value, ["id"])}`.as("id"),
				previous: (coreStore(db) === "postgres"
					? sql`NULLIF(${previous}, 'null'::jsonb)`
					: previous
				).as("previous"),
				schema: jsonRead(db, value, ["schema"], "json").as("schema"),
			})
			.from(
				coreStore(db) === "postgres"
					? sql`jsonb_array_elements(${payload}::text::jsonb) AS input(value)`
					: sql`json_each(${payload}) AS input`,
			),
	);
	// Recheck the previous schema and sensitivity under the write lock.
	const unchanged =
		coreStore(db) === "postgres"
			? sql`${appTools.outputSchema} IS NOT DISTINCT FROM ${candidates.previous}`
			: sql`${appTools.outputSchema} IS ${candidates.previous}`;
	const changed = await db
		.with(candidates)
		.update(appTools)
		.set({
			outputSchema: sql`(${db.select({ schema: candidates.schema }).from(candidates).where(eq(candidates.id, appTools.id))})`,
			updatedAt: now,
		})
		.where(
			and(
				eq(appTools.sensitiveData, false),
				exists(
					db
						.select({ id: candidates.id })
						.from(candidates)
						.where(and(eq(candidates.id, appTools.id), unchanged)),
				),
			),
		)
		.returning({ id: appTools.id });
	return changed.length;
}
