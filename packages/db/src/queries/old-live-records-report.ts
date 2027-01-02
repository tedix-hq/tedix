/** The files of one organization, for the one-time live-record clean-up. */
import { desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { workspaceOutputIndex as index } from "../schema-pg/tables/workspaces";

export async function listOrganizationOutputIds(
	db: DbQueryClient,
	organizationId: string,
): Promise<string[]> {
	const rows = await db
		.selectDistinct({ outputId: index.outputId })
		.from(index)
		.where(eq(index.organizationId, organizationId));
	return rows.map(({ outputId }) => outputId);
}

/** Which workspace holds a file, in whichever organization. */
export async function findOutputOwner(db: DbQueryClient, outputId: string) {
	const [row] = await db
		.select({
			organizationId: index.organizationId,
			workspaceId: index.workspaceId,
		})
		.from(index)
		.where(eq(index.outputId, outputId))
		.orderBy(desc(index.isCurrent), desc(index.revision))
		.limit(1);
	return row;
}
