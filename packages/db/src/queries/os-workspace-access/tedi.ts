import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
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
export async function workspaceGuestTediAccess(
	database: DbQueryClient,
	organizationId: string,
	principal: { actorId: string; actorKind: string },
	tediId: string,
): Promise<"allowed" | "paused" | "denied"> {
	const tedi = await readWorkspaceTedi(database, organizationId, tediId);
	if (!tedi) return "denied";
	const selectable =
		principal.actorKind === "tedi"
			? principal.actorId === tediId
			: principal.actorKind === "user" &&
				(tedi.scope === "organization" ||
					tedi.ownerUserId === principal.actorId);
	if (!selectable) return "denied";
	if (tedi.status === "paused") return "paused";
	return tedi.status === "active" ? "allowed" : "denied";
}

export async function isWorkspaceGuestTediAllowed(
	...args: Parameters<typeof workspaceGuestTediAccess>
) {
	return (await workspaceGuestTediAccess(...args)) === "allowed";
}

/** A named Work executor must be active, runnable and selectable by the sender. */
export async function resolveWorkspaceWorkTedi(
	database: DbQueryClient,
	input: { organizationId: string; userId: string } & (
		| { id: string }
		| { name: string }
	),
) {
	const label = sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`;
	const matches = await database
		.select({ id: tedis.id, label: label.as("label") })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, input.organizationId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
				isNotNull(tedis.isolateAgentId),
				or(
					eq(tedis.scope, "organization"),
					eq(tedis.ownerUserId, input.userId),
				),
				"id" in input
					? eq(tedis.id, input.id)
					: sql`lower(${label}) = lower(${input.name})`,
			),
		)
		.limit(2);
	return matches.length === 1 ? matches[0] : undefined;
}
