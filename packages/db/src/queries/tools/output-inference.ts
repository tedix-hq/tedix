import {
	inferOutputSchema,
	mergeOutputSchemas,
	INFERRED_SCHEMA_PROVENANCE,
} from "@tedix/api-contract/utils/output-schema-inference";
import { and, eq, exists, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps } from "../../schema-pg/tables/access";
import { appTools } from "../../schema-pg/tables/apps";

/** Public catalog samples must never be inferred for sensitive installed rows. */
export async function inferCatalogToolOutputSchemas(
	db: DbClient,
	catalogAppId: string,
	toolName: string,
	sample: () => unknown,
): Promise<number> {
	const rows = await db
		.select({ id: appTools.id, outputSchema: appTools.outputSchema })
		.from(appTools)
		.innerJoin(apps, eq(appTools.appId, apps.id))
		.where(
			and(
				eq(apps.catalogAppId, catalogAppId),
				eq(appTools.toolId, toolName),
				eq(appTools.sensitiveData, false),
				sql`${appTools.config} ->> 'transport' = 'mcp'`,
				sql`${appTools.config} ->> 'mcpServerId' = ${catalogAppId}`,
				sql`${appTools.config} ->> 'mcpToolName' = ${toolName}`,
				sql`(${appTools.outputSchema} IS NULL OR ${appTools.outputSchema} ->> 'x-tedix-provenance' = 'inferred')`,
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
	const payload = sql.param({ updates }, appTools.outputSchema);
	const candidates = db.$with("candidate").as(
		db
			.select({
				id: sql<string>`input.id`.as("id"),
				previous: sql`input.previous`.as("previous"),
				schema: sql`input.schema`.as("schema"),
			})
			.from(
				sql`jsonb_to_recordset(${payload}::jsonb -> 'updates') AS input(id text, previous jsonb, schema jsonb)`,
			),
	);
	// Recheck the previous schema and sensitivity under the write lock.
	const unchanged = sql`${appTools.outputSchema} IS NOT DISTINCT FROM ${candidates.previous}`;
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
