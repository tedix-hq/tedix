import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { tediRoleAssignments } from "../schema/earned-delegation-roles";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createTedi, updateTedi } from "./tedis";
import { getTediById } from "./tedi-reads";
import { listTediRoster } from "./tedi-roster";

describe("listTediRoster", () => {
	it("searches and pages beyond 50 live tedis with tenant and retirement boundaries", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db.insert(coreTable(db, organizations)).values([
			{ id: "org-1", name: "One", slug: "one" },
			{ id: "org-2", name: "Two", slug: "two" },
		]);
		for (let index = 0; index < 55; index += 1) {
			await db.insert(coreTable(db, tedis)).values({
				id: `tedi-${index}`,
				organizationId: "org-1",
				name: `Worker ${index}`,
				slug: `worker-${String(index).padStart(3, "0")}`,
				displayName: index === 54 ? "Finance 100%" : `Worker ${index}`,
				status: index === 54 ? null : "active",
				lastActivityAt: index === 3 ? "2026-09-02T00:00:00.000Z" : null,
				lastSeenAt: index === 7 ? "2026-09-03T00:00:00.000Z" : null,
			});
		}
		await db.insert(coreTable(db, tedis)).values([
			{
				id: "retired-finance",
				organizationId: "org-1",
				name: "Finance",
				slug: "retired-finance",
				retiredAt: "2026-09-01T00:00:00.000Z",
			},
			{
				id: "other-finance",
				organizationId: "org-2",
				name: "Finance",
				slug: "other-finance",
			},
		]);
		await db.insert(coreTable(db, tediRoleAssignments)).values({
			id: "finance-role",
			organizationId: "org-1",
			tediId: "tedi-54",
			roleKey: "engineering-lead",
			roleName: "Engineering Lead",
			assignedAt: "2026-09-01T00:00:00.000Z",
			stageChangedAt: "2026-09-01T00:00:00.000Z",
		});

		const page = await listTediRoster(db, {
			organizationId: "org-1",
			limit: 50,
			offset: 50,
		});
		expect(page.total).toBe(55);
		expect(page.data).toHaveLength(5);
		expect(page.data.at(-1)?.id).toBe("tedi-54");

		const byRole = await listTediRoster(db, {
			organizationId: "org-1",
			limit: 50,
			offset: 0,
			search: "engineering lead",
		});
		expect(byRole.data.map((row) => row.id)).toEqual(["tedi-54"]);
		expect(byRole.total).toBe(1);

		const literal = await listTediRoster(db, {
			organizationId: "org-1",
			limit: 50,
			offset: 0,
			search: "%",
			status: "unknown",
		});
		expect(literal.data.map((row) => row.id)).toEqual(["tedi-54"]);
		expect(literal.total).toBe(1);

		const retired = await listTediRoster(db, {
			organizationId: "org-1",
			limit: 50,
			offset: 0,
			includeRetired: true,
		});
		expect(retired.data.map((row) => row.id)).toEqual(["retired-finance"]);
		expect(retired.total).toBe(1);

		// Sorting applies before paging, and tedis with no activity stay last
		// in both directions.
		for (const order of ["desc", "asc"] as const) {
			const first = await listTediRoster(db, {
				organizationId: "org-1",
				limit: 50,
				offset: 0,
				sort: "lastActivity",
				order,
			});
			expect(first.data.slice(0, 2).map((row) => row.id)).toEqual(
				order === "desc" ? ["tedi-7", "tedi-3"] : ["tedi-3", "tedi-7"],
			);
		}
		const lastByName = await listTediRoster(db, {
			organizationId: "org-1",
			limit: 50,
			offset: 50,
			sort: "name",
			order: "desc",
		});
		expect(lastByName.data.at(-1)?.id).toBe("tedi-54");
	});
});

it("stores the member's canonical owner on create and update", async () => {
	const { db, close } = await createMigratedPostgres();
	try {
		await db.insert(coreTable(db, organizations)).values([
			{ id: "org-1", name: "One", slug: "one" },
			{ id: "org-2", name: "Two", slug: "two" },
		]);
		await db.insert(coreTable(db, organizationMembers)).values([
			{
				id: "m-one",
				organizationId: "org-1",
				userId: "user-one",
				descopeUserId: "subject-one",
				email: "one@example.test",
			},
			{
				id: "m-two",
				organizationId: "org-1",
				userId: "user-two",
				descopeUserId: "subject-two",
				email: "two@example.test",
			},
			{
				id: "m-other",
				organizationId: "org-2",
				userId: "other-user",
				descopeUserId: "subject-one",
				email: "other@example.test",
			},
			{
				id: "m-collision",
				organizationId: "org-1",
				userId: "user-three",
				descopeUserId: "user-one",
				email: "three@example.test",
			},
		]);
		const data = {
			id: "owned",
			organizationId: "org-1",
			name: "Owned",
			slug: "owned",
			ownerUserId: "subject-one",
		};
		expect((await createTedi(db, data)).ownerUserId).toBe("user-one");
		expect(
			(await updateTedi(db, data.id, { ownerUserId: "subject-two" }))
				?.ownerUserId,
		).toBe("user-two");
		expect(
			(await updateTedi(db, data.id, { ownerUserId: "user-one" }))?.ownerUserId,
		).toBe("user-one");
		await expect(
			updateTedi(db, data.id, { ownerUserId: "other-user" }),
		).rejects.toThrow("canonical organization member");
		await expect(
			createTedi(db, {
				...data,
				id: "invalid",
				slug: "invalid",
				ownerUserId: "unknown",
			}),
		).rejects.toThrow("canonical organization member");
		expect((await getTediById(db, "owned"))?.ownerUserId).toBe("user-one");
	} finally {
		await close();
	}
});
