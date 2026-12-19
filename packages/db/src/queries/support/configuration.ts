import { eq } from "drizzle-orm";
import type { SupportConfiguration } from "@tedix/api-contract/schemas/support";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { supportConfiguration as schemaSupportConfiguration } from "../../schema/support";

/** Installation singleton, read only by the reviewed support bridge handlers. */
export async function getSupportConfiguration(db: DbQueryClient) {
	const supportConfiguration = coreTable(db, schemaSupportConfiguration);
	return (
		(
			await db
				.select()
				.from(supportConfiguration)
				.where(eq(supportConfiguration.id, "default"))
				.limit(1)
		)[0]?.configuration ?? null
	);
}

export async function putSupportConfiguration(
	db: DbQueryClient,
	configuration: SupportConfiguration,
	now: string,
) {
	const supportConfiguration = coreTable(db, schemaSupportConfiguration);
	await db
		.insert(supportConfiguration)
		.values({ id: "default", configuration, updatedAt: now })
		.onConflictDoUpdate({
			target: supportConfiguration.id,
			set: { configuration, updatedAt: now },
		});
}
