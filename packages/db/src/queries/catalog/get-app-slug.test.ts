import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps } from "../../schema/apps";
import { appCatalog, type AppStatus } from "../../schema/catalog";
import { organizations } from "../../schema/organizations";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	assignUniqueCatalogAppSlug,
	claimCatalogAppSlug,
	generateSlug,
	getCatalogAppById,
	getCatalogAppBySlug,
	qualifySlugWithDomain,
} from "./get-app";

it("drops the name separator when it lands at the slug length limit", () => {
	const prefix = "a".repeat(49);
	expect(generateSlug(`${prefix} bcd`)).toBe(prefix);
});

it("drops the domain separator when it lands at the slug length limit", () => {
	const baseSlug = "a".repeat(49);
	expect(qualifySlugWithDomain(baseSlug, "vendor.com")).toBe(baseSlug);
});

/**
 * Catalog slugs are vendor names that every base app, connection provider,
 * tenant install and Code Mode namespace inherits. One row holds each slug,
 * and slug writes must claim atomically rather than check-then-insert.
 */
async function migratedDb() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return { db };
}

async function insertCatalogApp(
	db: DbClient,
	row: {
		id: string;
		slug?: string | null;
		status?: AppStatus;
		website?: string | null;
	},
) {
	await db.insert(coreTable(db, appCatalog)).values({
		id: row.id,
		slug: row.slug ?? null,
		name: row.id,
		connectorType: "MCP",
		status: row.status ?? "ENABLED",
		website: row.website ?? null,
		lastSyncedAt: "2026-01-01T00:00:00Z",
	});
}

describe("claimCatalogAppSlug", () => {
	it("fails the claim without touching the current holder", async () => {
		const { db } = await migratedDb();
		await insertCatalogApp(db, { id: "holder", slug: "mailer" });
		await insertCatalogApp(db, { id: "ours" });
		expect(await claimCatalogAppSlug(db, "ours", "mailer")).toBe(false);
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("holder");
		expect(await claimCatalogAppSlug(db, "ours", "mailer-2")).toBe(true);
	});
});

describe("assignUniqueCatalogAppSlug", () => {
	it("takes the plain slug from a disabled entry nothing was built from", async () => {
		const { db } = await migratedDb();
		await insertCatalogApp(db, {
			id: "69b89e99-legacy",
			slug: "mailer",
			status: "DISABLED",
		});
		await insertCatalogApp(db, { id: "live" });
		expect(await assignUniqueCatalogAppSlug(db, "live", "Mailer")).toBe(
			"mailer",
		);
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("live");
		expect((await getCatalogAppById(db, "69b89e99-legacy"))?.slug).toEqual(
			expect.any(String),
		);
	});

	it("numbers the slug when the holder is live or something was built from it", async () => {
		for (const builtFrom of [false, true]) {
			const { db } = await migratedDb();
			await insertCatalogApp(db, {
				id: "holder",
				slug: "mailer",
				status: builtFrom ? "DISABLED" : "ENABLED",
			});
			if (builtFrom) {
				await db.insert(coreTable(db, organizations)).values({
					id: "org-fixture",
					name: "Org Fixture",
					slug: "org-fixture",
				});
				await db.insert(coreTable(db, apps)).values({
					id: "app-fixture",
					organizationId: "org-fixture",
					name: "Fixture",
					slug: "fixture",
					catalogAppId: "holder",
				});
			}
			await insertCatalogApp(db, { id: "ours" });
			expect(await assignUniqueCatalogAppSlug(db, "ours", "Mailer")).toBe(
				"mailer-2",
			);
			expect((await getCatalogAppById(db, "holder"))?.slug).toBe("mailer");
		}
	});

	it("concedes a contested claim instead of duplicating the slug", async () => {
		// A rival writer lands the plain slug inside the check-then-claim window:
		// the query logger queues the rival insert on the same session just
		// before the claim statement is sent.
		let rival: Promise<unknown> | undefined;
		const store = await createMigratedPostgres((query) => {
			if (rival || !/^update "catalog"\."app_catalog" set/i.test(query)) return;
			rival = store.engine.query(
				`INSERT INTO catalog.app_catalog (id, slug, name, connector_type, last_synced_at, status)
				 VALUES ($1, $2, $3, $4, $5, $6)`,
				["rival", "mailer", "Rival", "MCP", "2026-01-01T00:00:00Z", "ENABLED"],
			);
		});
		onTestFinished(store.close);
		const { db } = store;
		await insertCatalogApp(db, { id: "ours" });
		expect(await assignUniqueCatalogAppSlug(db, "ours", "Mailer")).toBe(
			"mailer-2",
		);
		await rival;
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("rival");
	});

	it("qualifies with the domain only when the holder is a different vendor", async () => {
		const { db } = await migratedDb();
		await insertCatalogApp(db, {
			id: "breeze-hr",
			slug: "breeze",
			website: "https://breeze-hr.example",
		});
		await insertCatalogApp(db, { id: "breeze-pm" });
		expect(
			await assignUniqueCatalogAppSlug(db, "breeze-pm", "Breeze", {
				website: "https://breeze.pm",
			}),
		).toBe("breeze-pm");

		await insertCatalogApp(db, { id: "breeze-hr-2" });
		expect(
			await assignUniqueCatalogAppSlug(db, "breeze-hr-2", "Breeze", {
				website: "https://www.breeze-hr.example",
			}),
		).toBe("breeze-2");
	});
});
