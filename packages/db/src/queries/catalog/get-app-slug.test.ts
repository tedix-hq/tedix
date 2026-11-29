import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { apps } from "../../schema/apps";
import { appCatalog, type AppStatus } from "../../schema/catalog";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	assignUniqueCatalogAppSlug,
	claimCatalogAppSlug,
	getCatalogAppById,
	getCatalogAppBySlug,
	releaseRetiredCatalogSlug,
} from "./get-app";

/**
 * Catalog slugs are vendor names that every base app, connection provider,
 * tenant install and Code Mode namespace inherits. `app_catalog.slug` carries
 * no physical UNIQUE yet — the applied migration ledger has only
 * `app_catalog_slug_idx` — so duplicate holders are possible, resolution must
 * be deterministic, and slug writes must claim atomically rather than
 * check-then-insert.
 *
 * These tests run on the production migration ledger via createMigratedSqlite
 * so duplicated slugs are actually insertable.
 */
function migratedDb() {
	const sqlite = createMigratedSqlite();
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

async function insertCatalogApp(
	db: DbClient,
	row: {
		id: string;
		slug?: string | null;
		status?: AppStatus;
		website?: string | null;
		createdAt?: string | null;
	},
) {
	await db.insert(appCatalog).values({
		id: row.id,
		slug: row.slug ?? null,
		name: row.id,
		connectorType: "MCP",
		status: row.status ?? "ENABLED",
		website: row.website ?? null,
		createdAt: row.createdAt ?? null,
		lastSyncedAt: "2026-01-01T00:00:00Z",
	});
}

describe("getCatalogAppBySlug", () => {
	it("resolves a slug shared by two rows to the oldest claim", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, {
			id: "later-claim",
			slug: "mailer",
			createdAt: "2026-02-01T00:00:00Z",
		});
		await insertCatalogApp(db, {
			id: "first-claim",
			slug: "mailer",
			createdAt: "2026-01-01T00:00:00Z",
		});
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("first-claim");
	});

	it("breaks a createdAt tie by id", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, {
			id: "zzz",
			slug: "mailer",
			createdAt: "2026-01-01T00:00:00Z",
		});
		await insertCatalogApp(db, {
			id: "aaa",
			slug: "mailer",
			createdAt: "2026-01-01T00:00:00Z",
		});
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("aaa");
	});
});

describe("claimCatalogAppSlug", () => {
	it("fails the claim without touching the current holder", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, { id: "holder", slug: "mailer" });
		await insertCatalogApp(db, { id: "ours" });
		expect(await claimCatalogAppSlug(db, "ours", "mailer")).toBe(false);
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("holder");
		expect(await claimCatalogAppSlug(db, "ours", "mailer-2")).toBe(true);
	});

	it("re-claims a slug the row already holds", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, { id: "ours", slug: "mailer" });
		expect(await claimCatalogAppSlug(db, "ours", "mailer")).toBe(true);
	});
});

describe("releaseRetiredCatalogSlug", () => {
	it("releases every retired holder before reporting the slug free", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, {
			id: "aaa-retired",
			slug: "mailer",
			status: "DISABLED",
		});
		await insertCatalogApp(db, {
			id: "bbb-retired",
			slug: "mailer",
			status: "DISABLED",
		});
		expect(await releaseRetiredCatalogSlug(db, "mailer")).toBe(true);
		expect((await getCatalogAppById(db, "aaa-retired"))?.slug).toBe(
			"mailer-retired-aaa-reti",
		);
		expect((await getCatalogAppById(db, "bbb-retired"))?.slug).toBe(
			"mailer-retired-bbb-reti",
		);
		expect(await getCatalogAppBySlug(db, "mailer")).toBeNull();
	});

	it("releases nothing when a live holder shares the slug", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, {
			id: "retired",
			slug: "mailer",
			status: "DISABLED",
		});
		await insertCatalogApp(db, { id: "live", slug: "mailer" });
		expect(await releaseRetiredCatalogSlug(db, "mailer")).toBe(false);
		expect((await getCatalogAppById(db, "retired"))?.slug).toBe("mailer");
		expect((await getCatalogAppById(db, "live"))?.slug).toBe("mailer");
	});
});

describe("assignUniqueCatalogAppSlug", () => {
	it("takes the plain slug from a disabled entry nothing was built from", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, {
			id: "69b89e99-legacy",
			slug: "mailer",
			status: "DISABLED",
		});
		await insertCatalogApp(db, { id: "live" });
		expect(await assignUniqueCatalogAppSlug(db, "live", "Mailer")).toBe(
			"mailer",
		);
		expect((await getCatalogAppById(db, "69b89e99-legacy"))?.slug).toBe(
			"mailer-retired-69b89e99",
		);
	});

	it("numbers the slug when the holder is live or something was built from it", async () => {
		for (const builtFrom of [false, true]) {
			const { db } = migratedDb();
			await insertCatalogApp(db, {
				id: "holder",
				slug: "mailer",
				status: builtFrom ? "DISABLED" : "ENABLED",
			});
			if (builtFrom) {
				await db.insert(organizations).values({
					id: "org-fixture",
					name: "Org Fixture",
					slug: "org-fixture",
				});
				await db.insert(apps).values({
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
		// A rival writer lands the plain slug inside the check-then-claim window,
		// injected by the D1 facade's onPrepare seam just before the claim
		// statement is prepared.
		const sqlite = createMigratedSqlite();
		let injected = false;
		const db = createDbClient(
			createD1Facade(sqlite, {
				onPrepare(query, raw) {
					if (injected || !/^update "app_catalog" set/i.test(query)) return;
					injected = true;
					raw
						.prepare(
							`INSERT INTO app_catalog (id, slug, name, connector_type, last_synced_at, status)
							 VALUES (?, ?, ?, ?, ?, ?)`,
						)
						.run(
							"rival",
							"mailer",
							"Rival",
							"MCP",
							"2026-01-01T00:00:00Z",
							"ENABLED",
						);
				},
			}),
		);
		await insertCatalogApp(db, { id: "ours" });
		expect(await assignUniqueCatalogAppSlug(db, "ours", "Mailer")).toBe(
			"mailer-2",
		);
		expect(injected).toBe(true);
		expect((await getCatalogAppBySlug(db, "mailer"))?.id).toBe("rival");
	});

	it("qualifies with the domain only when every holder is a different vendor", async () => {
		const { db } = migratedDb();
		await insertCatalogApp(db, {
			id: "breeze-hr",
			slug: "breeze",
			website: "https://breeze-hr.example",
		});
		await insertCatalogApp(db, {
			id: "breeze-sec",
			slug: "breeze",
			website: "https://breezesec.example",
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
