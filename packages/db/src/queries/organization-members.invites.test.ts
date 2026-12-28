import { eq, getColumns, sql } from "drizzle-orm";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { createMigratedPostgres } from "../test/test-postgres";
import { onTestFinished, describe, expect, it } from "vite-plus/test";

import {
	acceptInvite,
	acceptPendingInvitations,
	addMember,
	inviteMember,
	recordMemberActivity,
} from "./organization-members";
import { ensureOrgAndMember } from "./organization-sync";
import { readIdentityRoutingCacheVersion } from "./auth-context-cache";
import { getMemberById } from "./member-reads";

const ORG = "org-invites";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return { db };
}

async function seedOrganization(db: Awaited<ReturnType<typeof setup>>["db"]) {
	await db.insert(organizations).values({
		id: ORG,
		name: "Invitation test organization",
		slug: "invitation-test-organization",
		descopeTenantId: "tenant-invites",
		createdAt: "2026-08-21T00:00:00.000Z",
		updatedAt: "2026-08-21T00:00:00.000Z",
	});
}

describe("inviteMember", () => {
	it("leaves an invitation without a user until someone accepts it", async () => {
		const { db } = await setup();
		await seedOrganization(db);

		const first = await inviteMember(db, ORG, "first@example.com");
		const second = await inviteMember(db, ORG, "second@example.com");

		expect(first.status).toBe("invited");
		expect(second.status).toBe("invited");
		expect(first).toMatchObject({ userId: null, descopeUserId: null });
		expect(second).toMatchObject({ userId: null, descopeUserId: null });
	});

	it("names the accepting user on the invited membership", async () => {
		const { db } = await setup();
		await seedOrganization(db);

		const invitation = await inviteMember(db, ORG, "accept@example.com");
		const accepted = await acceptInvite(db, invitation.id, "user-accepting");

		expect(accepted.status).toBe("active");
		expect(accepted.userId).toBe("user-accepting");
		// Accepting is not activity: the date stays in inviteAcceptedAt only.
		expect(accepted.lastActiveAt).toBeNull();
	});
});

describe("recordMemberActivity", () => {
	it("writes at most hourly and never flushes the sign-in cache", async () => {
		const { db } = await setup();
		await seedOrganization(db);
		const { id } = await inviteMember(db, ORG, "active@example.com");
		await acceptInvite(db, id, "user-active");
		const version = await readIdentityRoutingCacheVersion(db);
		const lastActive = async () => (await getMemberById(db, id))?.lastActiveAt;

		const first = new Date("2026-09-01T10:00:00.000Z");
		await recordMemberActivity(db, id, first);
		await recordMemberActivity(db, id, new Date("2026-09-01T10:59:00.000Z"));
		expect(await lastActive()).toBe(first.toISOString());

		const later = new Date("2026-09-01T11:01:00.000Z");
		await recordMemberActivity(db, id, later);
		expect(await lastActive()).toBe(later.toISOString());
		expect(await readIdentityRoutingCacheVersion(db)).toBe(version);
	});

	it("still flushes the sign-in cache when any other membership column changes", async () => {
		const { db } = await setup();
		await seedOrganization(db);
		const { id } = await inviteMember(db, ORG, "columns@example.com");

		for (const [key, column] of Object.entries(
			getColumns(organizationMembers),
		)) {
			if (key === "lastActiveAt") continue;
			const version = await readIdentityRoutingCacheVersion(db);
			await db
				.update(organizationMembers)
				.set({ [key]: sql`${sql.identifier(column.name)}` })
				.where(eq(organizationMembers.id, id));
			expect(await readIdentityRoutingCacheVersion(db), key).not.toBe(version);
		}
	});
});

describe("signing in without the invitation link", () => {
	const signIn = (db: Awaited<ReturnType<typeof setup>>["db"]) =>
		ensureOrgAndMember(db, {
			settlementMode: "external",
			descopeTenantId: "tenant-invites",
			identityIssuer: "https://identity.example.test",
			descopeUserId: "U-invitee",
			email: "Invitee@example.com",
			name: "Invited Person",
			role: "member",
		});

	it("accepts the pending invitation and keeps the invited role", async () => {
		const { db } = await setup();
		await seedOrganization(db);
		const invitation = await inviteMember(
			db,
			ORG,
			"invitee@example.com",
			"admin",
		);

		const first = await signIn(db);
		const second = await signIn(db);

		expect(first.created.member).toBe(false);
		expect(second.member.id).toBe(invitation.id);
		const rows = await db
			.select()
			.from(organizationMembers)
			.where(eq(organizationMembers.organizationId, ORG));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			id: invitation.id,
			status: "active",
			role: "admin",
			userId: first.user.id,
			inviteAcceptedAt: expect.any(String),
		});
	});

	it("closes leftover invitations and leaves other people's alone", async () => {
		const { db } = await setup();
		await seedOrganization(db);
		await db.insert(organizations).values({
			id: "org-second",
			name: "Second organization",
			slug: "second-organization",
		});
		// An earlier sign-in added a second row and left the invitation open.
		const member = await addMember(db, {
			organizationId: ORG,
			userId: "person",
			email: "invitee@example.com",
			role: "viewer",
			status: "active",
		});
		const pending = (id: string, organizationId: string, email: string) => ({
			id,
			organizationId,
			email,
			role: "admin" as const,
			status: "invited" as const,
		});
		await db.insert(organizationMembers).values([
			pending("leftover", ORG, "invitee@example.com"),
			pending("someone-else", ORG, "other@example.com"),
			{
				...pending("older", "org-second", "invitee@example.com"),
				invitedAt: "2026-08-21T00:00:00.000Z",
			},
			{
				...pending("newer", "org-second", "invitee@example.com"),
				invitedAt: "2026-08-22T00:00:00.000Z",
			},
		]);

		const accepted = await acceptPendingInvitations(db, {
			userId: "person",
			email: "invitee@example.com",
		});

		expect(accepted.map((row) => row.id)).toEqual(["newer"]);
		const rows = await db
			.select({
				id: organizationMembers.id,
				role: organizationMembers.role,
				status: organizationMembers.status,
			})
			.from(organizationMembers);
		expect(rows).toHaveLength(3);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ id: member.id, role: "viewer", status: "active" },
				{ id: "newer", role: "admin", status: "active" },
				{ id: "someone-else", role: "admin", status: "invited" },
			]),
		);
	});
});
