import { eq } from "drizzle-orm";
import { organizationMembers, organizations } from "../schema-pg/core";
import { createMigratedPostgres } from "../test/test-postgres";
import { onTestFinished, describe, expect, it } from "vite-plus/test";

import {
	acceptInvite,
	acceptPendingInvitations,
	addMember,
	inviteMember,
} from "./organization-members";
import { ensureOrgAndMember } from "./organization-sync";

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
	it("creates independent pending identities for different invitees", async () => {
		const { db } = await setup();
		await seedOrganization(db);

		const first = await inviteMember(db, ORG, "first@example.com");
		const second = await inviteMember(db, ORG, "second@example.com");

		expect(first.status).toBe("invited");
		expect(second.status).toBe("invited");
		expect(first.descopeUserId).toBe(`pending:${first.id}`);
		expect(second.descopeUserId).toBe(`pending:${second.id}`);
		expect(second.descopeUserId).not.toBe(first.descopeUserId);
	});

	it("replaces the pending identity with the verified provider subject on acceptance", async () => {
		const { db } = await setup();
		await seedOrganization(db);

		const invitation = await inviteMember(db, ORG, "accept@example.com");
		const accepted = await acceptInvite(
			db,
			invitation.id,
			"U-verified-subject",
			"user-accepting",
		);

		expect(accepted.status).toBe("active");
		expect(accepted.descopeUserId).toBe("U-verified-subject");
		expect(accepted.userId).toBe("user-accepting");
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
			descopeUserId: "U-invitee",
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
			descopeUserId: "U-invitee",
			email: "invitee@example.com",
			role: "viewer",
			status: "active",
		});
		const pending = (id: string, organizationId: string, email: string) => ({
			id,
			organizationId,
			email,
			descopeUserId: `pending:${id}`,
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
			descopeUserId: "U-invitee",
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
