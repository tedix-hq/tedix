import type { DbQueryClient } from "../../query-client";
import { osGadgetOutputPins } from "../../schema-pg/tables/os-apps";

/** Keep exact versions for an app; repeating a pin changes nothing. */
export async function pinOsGadgetOutputRevisions(
	db: DbQueryClient,
	scope: { organizationId: string; gadgetId: string },
	files: readonly { outputId: string; revisionId: string }[],
): Promise<void> {
	if (!files.length) return;
	const createdAt = new Date().toISOString();
	await db
		.insert(osGadgetOutputPins)
		.values(
			files.map(({ outputId, revisionId }) => ({
				organizationId: scope.organizationId,
				gadgetId: scope.gadgetId,
				outputId,
				revisionId,
				createdAt,
			})),
		)
		.onConflictDoNothing();
}
