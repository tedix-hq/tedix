import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { tedis } from "../../schema-pg/tables/tedis";

export async function readWorkspaceTedi(
	database: DbQueryClient,
	organizationId: string,
	tediId: string,
) {
	const [tedi] = await database
		.select({
			status: tedis.status,
			scope: tedis.scope,
			ownerUserId: tedis.ownerUserId,
		})
		.from(tedis)
		.where(and(eq(tedis.id, tediId), eq(tedis.organizationId, organizationId)))
		.limit(1);
	return tedi;
}

/** Selecting a guest cannot impersonate another person's personal tedi. */
export async function isWorkspaceGuestTediAllowed(
	database: DbQueryClient,
	organizationId: string,
	principal: { actorId: string; actorKind: string },
	tediId: string,
): Promise<boolean> {
	const tedi = await readWorkspaceTedi(database, organizationId, tediId);
	if (!tedi || tedi.status !== "active") return false;
	if (principal.actorKind === "tedi") return principal.actorId === tediId;
	return (
		principal.actorKind === "user" &&
		(tedi.scope === "organization" || tedi.ownerUserId === principal.actorId)
	);
}
