import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { eq } from "drizzle-orm";
import { onTestFinished, describe, expect, it } from "vite-plus/test";

import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { countActiveBuilderSeats } from "./member-seats";
import { getMemberById } from "./member-reads";
import { updateMemberRole } from "./organization-members";

const ORG = "org-roles";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db.insert(coreTable(db, organizations)).values([
		{ id: ORG, name: "Role test", slug: "role-test" },
		{ id: "other-org", name: "Other organization", slug: "other-organization" },
	]);
	await db.insert(coreTable(db, organizationMembers)).values(
		["first", "second"].map((id) => ({
			id,
			organizationId: ORG,
			descopeUserId: id,
			email: `${id}@example.com`,
			role: "owner" as const,
			status: "active" as const,
		})),
	);
	return db;
}

it("counts active human builders in the selected organization", async () => {
	const db = await setup();
	const memberships = [
		{ id: "admin", role: "admin" },
		{ id: "member", role: "member" },
		{ id: "viewer", role: "viewer" },
		{ id: "invited", role: "admin", status: "invited" },
		{ id: "deactivated", role: "admin", status: "deactivated" },
		{ id: "agent", role: "member", kind: "external_agent" },
		{ id: "other-owner", role: "owner", organizationId: "other-org" },
	] as const;
	await db.insert(coreTable(db, organizationMembers)).values(
		memberships.map((membership) => ({
			organizationId: ORG,
			email: `${membership.id}@example.com`,
			descopeUserId: membership.id,
			...membership,
		})),
	);

	expect(await countActiveBuilderSeats(db, ORG)).toBe(4);
});

describe("updateMemberRole", () => {
	it("refuses exactly one concurrent demotion of the last two owners", async () => {
		const db = await setup();
		const results = await Promise.all([
			updateMemberRole(db, ORG, "second", "admin"),
			updateMemberRole(db, ORG, "first", "admin"),
		]);

		expect(results.filter((result) => result === undefined)).toHaveLength(1);
		expect(results.filter((result) => result?.role === "admin")).toHaveLength(
			1,
		);
	});

	it("does not count inactive or foreign owners and preserves ordinary role changes", async () => {
		const db = await setup();
		await db
			.update(coreTable(db, organizationMembers))
			.set({ status: "deactivated" })
			.where(eq(organizationMembers.id, "second"));
		await db.insert(coreTable(db, organizationMembers)).values({
			id: "foreign-owner",
			organizationId: "other-org",
			descopeUserId: "foreign-owner",
			email: "foreign@example.com",
			role: "owner",
			status: "active",
		});

		expect(await updateMemberRole(db, ORG, "first", "viewer")).toBeUndefined();
		expect((await getMemberById(db, "first"))?.role).toBe("owner");
		expect(
			await updateMemberRole(db, ORG, "foreign-owner", "admin"),
		).toBeUndefined();
		expect((await getMemberById(db, "foreign-owner"))?.role).toBe("owner");
		expect((await updateMemberRole(db, ORG, "first", "owner"))?.role).toBe(
			"owner",
		);
		await db.insert(coreTable(db, organizationMembers)).values({
			id: "member",
			organizationId: ORG,
			descopeUserId: "member",
			email: "member@example.com",
			role: "member",
		});
		expect((await updateMemberRole(db, ORG, "member", "admin"))?.role).toBe(
			"admin",
		);
		expect((await updateMemberRole(db, ORG, "member", "owner"))?.role).toBe(
			"owner",
		);
	});
});
