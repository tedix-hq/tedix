/** The files of one organization, for the one-time live-record clean-up. */
import { eq } from "drizzle-orm";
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
