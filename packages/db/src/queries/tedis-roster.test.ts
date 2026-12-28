import { signInIdentities } from "../test/sign-in-identity";
import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { createTedi, updateTedi } from "./tedis";
import { getTediById } from "./tedi-reads";
import { listTediRoster } from "./tedi-roster";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { tediRoleAssignments, tedis } from "../schema-pg/tables/tedis";

describe("listTediRoster", () => {
	it("searches and pages beyond 50 live tedis with tenant and retirement boundaries", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db.insert(organizations).values([
			{ id: "org-1", name: "One", slug: "one" },
			{ id: "org-2", name: "Two", slug: "two" },
		]);
		for (let index = 0; index < 55; index += 1) {
			await db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: `tedi-${index}`,
				organizationId: "org-1",
				name: index === 0 ? "Accounting" : `Worker ${index}`,
				slug: `worker-${String(index).padStart(3, "0")}`,
				displayName: index === 54 ? "Finance 100%" : null,
				status: index === 54 ? null : "active",
				lastActivityAt: index === 3 ? "2026-09-02T00:00:00.000Z" : null,
				lastSeenAt: index === 7 ? "2026-09-03T00:00:00.000Z" : null,
			});
		}
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: "retired-finance",
				organizationId: "org-1",
				name: "Finance",
				slug: "retired-finance",
				retiredAt: "2026-09-01T00:00:00.000Z",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: "other-finance",
				organizationId: "org-2",
				name: "Finance",
				slug: "other-finance",
			},
		]);
		await db.insert(tediRoleAssignments).values({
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
			sort: "name",
			order: "desc",
		});
		expect(page.total).toBe(55);
		expect(page.data).toHaveLength(5);
		expect(page.data.slice(-2).map((row) => row.id)).toEqual([
			"tedi-54",
			"tedi-0",
		]);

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
				limit: 2,
				offset: 0,
				sort: "lastActivity",
				order,
			});
			expect(first.data.map((row) => row.id)).toEqual(
				order === "desc" ? ["tedi-7", "tedi-3"] : ["tedi-3", "tedi-7"],
			);
		}
	});
});

it("stores the member's canonical owner on create and update", async () => {
	const { db, close } = await createMigratedPostgres();
	try {
		await db.insert(organizations).values([
			{ id: "org-1", name: "One", slug: "one" },
			{ id: "org-2", name: "Two", slug: "two" },
		]);
		await db.insert(organizationMembers).values([
			{
				id: "m-one",
				organizationId: "org-1",
				userId: "user-one",
				email: "one@example.test",
			},
			{
				id: "m-two",
				organizationId: "org-1",
				userId: "user-two",
				email: "two@example.test",
			},
			{
				id: "m-other",
				organizationId: "org-2",
				userId: "other-user",
				email: "other@example.test",
			},
			{
				id: "m-collision",
				organizationId: "org-1",
				userId: "user-three",
				email: "three@example.test",
			},
		]);
		await db.run(
			sql.raw(
				signInIdentities({
					"user-one": "subject-one",
					"user-two": "subject-two",
					"user-three": "user-one",
				}),
			),
		);
		const data = {
			runtimeProfileId: "fixture-runtime",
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
		await updateTedi(db, data.id, { ownerUserId: "user-one" });
		await expect(
			updateTedi(db, data.id, { ownerUserId: "other-user" }),
		).rejects.toThrow();
		await expect(
			createTedi(db, {
				...data,
				id: "invalid",
				slug: "invalid",
				ownerUserId: "unknown",
			}),
		).rejects.toThrow();
		expect(await getTediById(db, "invalid")).toBeUndefined();
		expect((await getTediById(db, "owned"))?.ownerUserId).toBe("user-one");
	} finally {
		await close();
	}
});
