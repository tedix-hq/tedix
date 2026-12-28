import { signInIdentities } from "../test/sign-in-identity";
import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	listCallableTedisBySlugs,
	listTediRuntimeMetaBySlugs,
} from "./tedi-slug-lookups";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { tediCustomDomains, tedis } from "../schema-pg/tables/tedis";
import { lookupTediByHostname } from "../utils/tedi-routing";

/**
 * Minimal drizzle double: `select().from().where()` resolves to `rows`.
 * `select` is a spy so we can assert the empty-slug guard short-circuits before
 * touching the database.
 */
function makeDb(rows: unknown[]): {
	db: DbClient;
	select: ReturnType<typeof vi.fn>;
} {
	const node = {
		from: () => node,
		where: () => Promise.resolve(rows),
	};
	const select = vi.fn(() => node);
	return { db: { select } as unknown as DbClient, select };
}

describe("listTediRuntimeMetaBySlugs", () => {
	it("short-circuits on an empty slug list without querying", async () => {
		const { db, select } = makeDb([{ slug: "x" }]);
		const out = await listTediRuntimeMetaBySlugs(db, []);
		expect(out).toEqual([]);
		expect(select).not.toHaveBeenCalled();
	});
});

describe("listCallableTedisBySlugs", () => {
	it("returns organization tedis to the organization and a personal tedi only to its owner", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db.insert(organizations).values([
			{ id: "org-1", name: "One", slug: "one" },
			{ id: "org-2", name: "Two", slug: "two" },
		]);
		await db.insert(organizationMembers).values([
			{
				id: "m-owner",
				organizationId: "org-1",
				userId: "user-owner",
				email: "owner@example.test",
			},
			{
				id: "m-other",
				organizationId: "org-1",
				userId: "user-other",
				email: "other@example.test",
			},
			{
				id: "m-left",
				organizationId: "org-1",
				userId: "user-left",
				email: "left@example.test",
				status: "deactivated",
			},
			// The same person in another organization owns nothing in org-1.
			{
				id: "m-elsewhere",
				organizationId: "org-2",
				userId: "user-elsewhere",
				email: "elsewhere@example.test",
			},
		]);
		await db.run(
			sql.raw(
				signInIdentities({
					"user-owner": "subject-owner",
					"user-other": "subject-other",
					"user-left": "subject-left",
					"user-elsewhere": "subject-elsewhere",
				}),
			),
		);
		const tedi = (
			slug: string,
			values: Partial<typeof tedis.$inferInsert> = {},
		) => ({
			id: `id-${slug}`,
			organizationId: "org-1",
			name: slug,
			slug,
			scope: "organization" as const,
			status: "active" as const,
			runtimeState: "active" as const,
			...values,
		});
		for (const row of [
			tedi("shared"),
			tedi("mine", { scope: "personal", ownerUserId: "user-owner" }),
			tedi("theirs", { scope: "personal", ownerUserId: "user-other" }),
			tedi("left", { scope: "personal", ownerUserId: "user-left" }),
			tedi("ownerless", { scope: "personal" }),
			tedi("archived", { runtimeState: "archived" }),
			tedi("paused", { status: "paused" }),
			tedi("provisioning", { status: "provisioning" }),
			tedi("broken", { status: "error" }),
			tedi("retired", { retiredAt: "2026-11-01T00:00:00.000Z" }),
			tedi("mine-archived", {
				scope: "personal",
				ownerUserId: "user-owner",
				runtimeState: "archived",
			}),
			tedi("foreign", { organizationId: "org-2" }),
			tedi("foreign-mine", {
				organizationId: "org-2",
				scope: "personal",
				ownerUserId: "user-owner",
			}),
		])
			await db
				.insert(tedis)
				.values({ runtimeProfileId: "fixture-runtime", ...row });
		const slugs = [
			"shared",
			"mine",
			"theirs",
			"left",
			"ownerless",
			"archived",
			"paused",
			"provisioning",
			"broken",
			"retired",
			"mine-archived",
			"foreign",
			"foreign-mine",
		];
		const callable = async (callerUserId?: string, organizationId = "org-1") =>
			(
				await listCallableTedisBySlugs(db, {
					organizationId,
					slugs,
					callerUserId,
				})
			)
				.map((row) => row.slug)
				.sort();

		expect(await callable("user-owner")).toEqual(["mine", "shared"]);
		expect(await callable("subject-owner")).toEqual(["mine", "shared"]);
		// Another member, a deactivated owner, a stranger and a caller that is
		// not a person get organization tedis only.
		expect(await callable("user-other")).toEqual(["shared", "theirs"]);
		expect(await callable("user-left")).toEqual(["shared"]);
		expect(await callable("user-elsewhere")).toEqual(["shared"]);
		expect(await callable()).toEqual(["shared"]);
		// Another organization never sees org-1's tedis, nor the owner's there.
		expect(await callable("user-elsewhere", "org-2")).toEqual(["foreign"]);
		expect(
			await listCallableTedisBySlugs(db, {
				organizationId: "org-1",
				slugs: ["mine"],
				callerUserId: "user-owner",
			}),
		).toEqual([
			{
				slug: "mine",
				id: "id-mine",
				organizationId: "org-1",
				scope: "personal",
				runtimeKind: "agent",
			},
		]);
	});
});

describe("lookupTediByHostname", () => {
	it("routes by slug, lets an active custom domain win, and never reaches a retired tedi", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db
			.insert(organizations)
			.values({ id: "org-1", name: "One", slug: "one" });
		const tedi = (id: string, retiredAt?: string) => ({
			id,
			organizationId: "org-1",
			name: id,
			slug: id,
			runtimeProfileId: "fixture-runtime",
			retiredAt,
		});
		await db
			.insert(tedis)
			.values([tedi("live"), tedi("other"), tedi("gone", "2026-01-01")]);
		const domain = (
			hostname: string,
			tediId: string,
			status: "active" | "pending",
		) => ({
			id: hostname,
			hostname,
			tediId,
			status,
		});
		await db
			.insert(tediCustomDomains)
			.values([
				domain("ai.example.test", "live", "active"),
				domain("pending.example.test", "live", "pending"),
				domain("gone.example.test", "gone", "active"),
				domain("other.tedi.tedix.dev", "live", "active"),
			]);
		const reached = async (hostname: string) =>
			(await lookupTediByHostname(db, hostname))?.id;

		expect(await reached("live.tedi.tedix.dev")).toBe("live");
		expect(await reached("gone.tedi.tedix.dev")).toBeUndefined();
		expect(await reached("ai.example.test")).toBe("live");
		expect(await reached("pending.example.test")).toBeUndefined();
		expect(await reached("gone.example.test")).toBeUndefined();
		expect(await reached("other.tedi.tedix.dev")).toBe("live");
	});
});
