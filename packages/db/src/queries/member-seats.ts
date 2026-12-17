import { coreTable } from "../core-store/client";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

/** Conditional tenant-scoped identity write; never grants the represented user's access. */
export async function setMemberIdentity(
	db: DbClient,
	organizationId: string,
	memberId: string,
	identity:
		| { kind: "human" }
		| {
				kind: "external_agent" | "browser_agent";
				displayName: string;
				representedUserId: string;
				/** The agent's own avatar; `undefined` leaves the stored value alone. */
				avatarUrl?: string | null;
		  },
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const representedUserId =
		identity.kind !== "human" ? identity.representedUserId : null;
	return (
		await db
			.update(organizationMembers)
			.set({
				kind: identity.kind,
				representedUserId,
				...(identity.kind !== "human"
					? {
							name: identity.displayName,
							...(identity.avatarUrl !== undefined
								? { avatarUrl: identity.avatarUrl }
								: {}),
						}
					: {}),
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(organizationMembers.organizationId, organizationId),
					eq(organizationMembers.id, memberId),
					eq(organizationMembers.status, "active"),
					identity.kind === "browser_agent"
						? and(
								isNotNull(organizationMembers.userId),
								inArray(organizationMembers.role, ["member", "viewer"]),
							)
						: undefined,
					representedUserId
						? sql`EXISTS (SELECT 1 FROM organization_members AS person WHERE person.organization_id = ${organizationId} AND person.user_id = ${representedUserId} AND person.status = 'active' AND person.kind = 'human' AND person.id <> ${memberId})`
						: undefined,
				),
			)
			.returning()
	)[0];
}

/** Retain the seat as inactive so a still-valid browser JWT cannot regain access. */
export async function suspendBrowserAgentSeat(
	db: DbQueryClient,
	input: { organizationId: string; memberId: string; actorUserId: string },
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const [seat] = await db
		.update(organizationMembers)
		.set({ status: "deactivated", updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(organizationMembers.organizationId, input.organizationId),
				eq(organizationMembers.id, input.memberId),
				eq(organizationMembers.kind, "browser_agent"),
				inArray(organizationMembers.role, ["member", "viewer"]),
				sql`EXISTS (SELECT 1 FROM organization_members AS actor WHERE actor.organization_id = ${input.organizationId} AND actor.user_id = ${input.actorUserId} AND actor.status = 'active' AND actor.kind = 'human' AND (actor.role IN ('owner', 'admin') OR actor.user_id = ${organizationMembers.representedUserId}))`,
			),
		)
		.returning();
	return seat;
}

/** Count the active human members who can build in the organization. */
export function countActiveBuilderSeats(
	db: DbQueryClient,
	organizationId: string,
): Promise<number> {
	const members = coreTable(db, d1OrganizationMembers);
	return db.$count(
		members,
		and(
			eq(members.organizationId, organizationId),
			eq(members.status, "active"),
			eq(members.kind, "human"),
			inArray(members.role, ["owner", "admin", "member"]),
		),
	);
}
