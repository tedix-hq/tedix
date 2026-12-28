import { eq } from "drizzle-orm";
import type { SupportConfiguration } from "@tedix/api-contract/schemas/support";
import type { DbQueryClient } from "../../query-client";
import { supportConfiguration } from "../../schema-pg/tables/platform";

/** Installation singleton, read only by the reviewed support bridge handlers. */
export async function getSupportConfiguration(db: DbQueryClient) {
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
	await db
		.insert(supportConfiguration)
		.values({ id: "default", configuration, updatedAt: now })
		.onConflictDoUpdate({
			target: supportConfiguration.id,
			set: { configuration, updatedAt: now },
		});
}
