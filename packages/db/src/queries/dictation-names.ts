import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { osGadgets } from "../schema-pg/tables/os-apps";
import { tedis } from "../schema-pg/tables/tedis";
import { projects } from "../schema-pg/tables/work";
import { osWorkspaces } from "../schema-pg/tables/workspaces";
import { osWorkspaceDisplayName } from "./os-workspaces/display-name";
import { osWorkspaceVisibleToPredicate } from "./os-workspaces/workspaces";

const MAX_NAMES = 50;
const MAX_NAME_CHARS = 60;
/** Newest of each kind; together a few more than the list holds. */
const PER_KIND = 20;

/**
 * Names a person may say while dictating: the tedis, workspaces, projects and
 * workspace apps of the organization that this person can open. Someone
 * else's private workspace, its apps and their personal tedi stay out.
 */
export async function listDictationNames(
	db: DbQueryClient,
	person: { organizationId: string; userId: string },
): Promise<string[]> {
	const { organizationId, userId } = person;
	const visible = and(
		eq(osWorkspaces.organizationId, organizationId),
		eq(osWorkspaces.status, "active"),
		osWorkspaceVisibleToPredicate({ userIds: [userId] }),
	);
	const kinds = await db.batch([
		db
			.select({
				name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`.as(
					"name",
				),
			})
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, organizationId),
					isNull(tedis.retiredAt),
					or(eq(tedis.scope, "organization"), eq(tedis.ownerUserId, userId)),
				),
			)
			.orderBy(sql`${tedis.lastActivityAt} desc nulls last`)
			.limit(PER_KIND),
		db
			.select({ name: osWorkspaces.name })
			.from(osWorkspaces)
			.where(visible)
			.orderBy(desc(osWorkspaces.updatedAt))
			.limit(PER_KIND),
		db
			.select({ name: projects.name })
			.from(projects)
			.where(
				and(eq(projects.orgId, organizationId), eq(projects.status, "active")),
			)
			.orderBy(sql`${projects.updatedAt} desc nulls last`)
			.limit(PER_KIND),
		db
			.select({ name: osGadgets.name })
			.from(osGadgets)
			.innerJoin(osWorkspaces, eq(osWorkspaces.id, osGadgets.workspaceId))
			.where(
				and(
					eq(osGadgets.organizationId, organizationId),
					eq(osGadgets.status, "active"),
					visible,
				),
			)
			.orderBy(desc(osGadgets.updatedAt))
			.limit(PER_KIND),
	]);
	const names = new Map<string, string>();
	// One of each kind in turn, so a long list of apps cannot push out tedis.
	for (let index = 0; index < PER_KIND; index++)
		for (const rows of kinds) {
			const name = osWorkspaceDisplayName(rows[index]?.name ?? "")
				.replace(/\s+/g, " ")
				.trim();
			if (!name || name.length > MAX_NAME_CHARS || name === "Chats") continue;
			if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
		}
	return [...names.values()].slice(0, MAX_NAMES);
}
