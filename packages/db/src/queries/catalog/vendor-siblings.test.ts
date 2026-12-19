// @ts-nocheck - package test type dependencies are not part of the db tsconfig.
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps } from "../../schema/apps";
import { organizations } from "../../schema/organizations";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getCatalogAppById, updateCatalogApp } from "./get-app";
import { syncCatalogAppFromStore } from "./upsert-sync";
import {
	applyCatalogPlainSlugReassignment,
	type ClassifyCatalogInstallability,
	planCatalogPlainSlugReassignment,
	rankVendorSiblings,
} from "./vendor-siblings";

async function migratedStore() {
	const store = await createMigratedPostgres();
	onTestFinished(store.close);
	return store;
}

async function migratedDb(): Promise<DbClient> {
	return (await migratedStore()).db;
}

const officialListing = {
	source: "official",
	sourceAppId: "https://mcp.pipewise.example/mcp",
	name: "Pipewise",
	connectorType: "MCP",
	baseUrl: "https://mcp.pipewise.example/mcp",
	website: "https://pipewise.example",
} as const;

it("ranks siblings by installability, tool count, and their best listing source", () => {
	const rich = {
		installabilityState: "needs_base_app",
		mcpToolCount: 40,
	} as const;
	const ranked = rankVendorSiblings([
		{ ...rich, id: "chatgpt-rich", sources: ["chatgpt"] },
		{ ...rich, id: "claude-rich", sources: ["claude"] },
		{ ...rich, id: "multi-store-rich", sources: ["chatgpt", "official"] },
		{ ...rich, id: "official-thin", mcpToolCount: 5, sources: ["official"] },
		{
			id: "installable",
			installabilityState: "installable",
			mcpToolCount: 1,
			sources: ["chatgpt"],
		},
		{
			id: "listing",
			installabilityState: "listing_only",
			mcpToolCount: 90,
			sources: ["official"],
		},
		{
			id: "disabled",
			installabilityState: "disabled",
			mcpToolCount: 200,
			sources: ["official"],
		},
	]);
	expect(ranked.map((row) => row.id)).toEqual([
		"installable",
		"multi-store-rich",
		"claude-rich",
		"chatgpt-rich",
		"official-thin",
		"listing",
		"disabled",
	]);
});

describe("plain-slug reassignment", () => {
	const classify: ClassifyCatalogInstallability = (app) =>
		app.connectorType === "MCP" ? "needs_base_app" : "service_connector";
	const request = { slug: "pipewise", classifyInstallability: classify };

	async function seedVendor(db: DbClient) {
		const brokered = await syncCatalogAppFromStore(db, {
			...officialListing,
			source: "chatgpt",
			sourceAppId: "connector_pipewise",
			connectorType: "SERVICE",
			baseUrl: null,
		});
		const runnable = await syncCatalogAppFromStore(db, officialListing);
		return { brokered: brokered!.app, runnable: runnable!.app };
	}

	it("leaves the slug alone in a dry run and swaps it on apply", async () => {
		const db = await migratedDb();
		const { brokered, runnable } = await seedVendor(db);

		const plan = await planCatalogPlainSlugReassignment(db, request);
		expect((await getCatalogAppById(db, brokered.id))?.slug).toBe("pipewise");

		await applyCatalogPlainSlugReassignment(db, plan!);
		expect((await getCatalogAppById(db, runnable.id))?.slug).toBe("pipewise");
		expect((await getCatalogAppById(db, brokered.id))?.slug).toBe(
			runnable.slug,
		);

		expect((await planCatalogPlainSlugReassignment(db, request))?.action).toBe(
			"keep",
		);
	});

	it("keeps the slug on a tie and never hands it to a template endpoint", async () => {
		const db = await migratedDb();
		const endpoint = "https://mcp.pipewise.example/openai";
		await syncCatalogAppFromStore(db, {
			...officialListing,
			source: "chatgpt",
			sourceAppId: endpoint,
			baseUrl: endpoint,
		});
		const tied = await syncCatalogAppFromStore(db, officialListing);
		const tie = await planCatalogPlainSlugReassignment(db, request);
		expect(tie?.action).toBe("keep");

		await updateCatalogApp(db, tied!.app.id, {
			mcpToolCount: 40,
			baseUrl: "{url}",
			mcpEndpointNormalized: null,
		});
		const template = await planCatalogPlainSlugReassignment(db, request);
		expect(template?.action).toBe("keep");
	});

	it("blocks reassignment when an organization app is built from the holder", async () => {
		const db = await migratedDb();
		const { brokered } = await seedVendor(db);
		const now = new Date().toISOString();
		await db.insert(coreTable(db, organizations)).values({
			id: "org-fictional",
			name: "Fictional Co",
			slug: "fictional-co",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(coreTable(db, apps)).values({
			id: "app-on-holder",
			organizationId: "org-fictional",
			name: "Pipewise",
			slug: "pipewise",
			catalogAppId: brokered.id,
			sourceAppId: null,
		});

		const plan = await planCatalogPlainSlugReassignment(db, request);
		expect(plan?.action).toBe("blocked");
	});

	it("reports a contested claim instead of duplicating the slug", async () => {
		const { db, engine } = await migratedStore();
		// A rival takes the plain slug right after the holder is parked, just
		// before the winner claims it.
		await engine.exec(`
			CREATE FUNCTION test_rival_claim() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				INSERT INTO catalog.app_catalog (id, slug, name, connector_type, last_synced_at, status)
				VALUES ('rival', 'pipewise', 'Rival', 'MCP', '2026-01-01T00:00:00Z', 'ENABLED');
				RETURN NULL;
			END$$;
			CREATE TRIGGER test_rival_claim AFTER UPDATE OF slug ON catalog.app_catalog
				FOR EACH ROW WHEN (NEW.slug LIKE 'pipewise-reassigning-%')
				EXECUTE FUNCTION test_rival_claim();
		`);
		const { brokered, runnable } = await seedVendor(db);
		const plan = await planCatalogPlainSlugReassignment(db, request);
		await expect(applyCatalogPlainSlugReassignment(db, plan!)).rejects.toThrow(
			/another row claimed it/,
		);
		expect((await getCatalogAppById(db, "rival"))?.slug).toBe("pipewise");
		expect((await getCatalogAppById(db, runnable.id))?.slug).toBe(
			runnable.slug,
		);
		const parkedSlug = (await getCatalogAppById(db, brokered.id))?.slug;
		expect(parkedSlug).toBeTruthy();
		expect(["pipewise", runnable.slug]).not.toContain(parkedSlug);
	});
});

describe("lookalike names", () => {
	const lookalikeName = "Pip\u0435wise";

	it("imports a mixed-script name hidden from browsing", async () => {
		const db = await migratedDb();
		const lookalike = await syncCatalogAppFromStore(db, {
			...officialListing,
			source: "chatgpt",
			sourceAppId: "asdk_lookalike",
			name: lookalikeName,
			baseUrl: "https://lookalike.example/mcp",
			website: "https://lookalike.example",
		});
		const genuine = await syncCatalogAppFromStore(db, officialListing);
		expect(
			(await getCatalogAppById(db, lookalike!.app.id))?.isDiscoverable,
		).toBe(false);
		expect((await getCatalogAppById(db, genuine!.app.id))?.isDiscoverable).toBe(
			true,
		);
	});

	it("keeps a clean name when a store sync sends a lookalike spelling", async () => {
		const db = await migratedDb();
		const first = await syncCatalogAppFromStore(db, officialListing);
		await syncCatalogAppFromStore(db, {
			...officialListing,
			name: lookalikeName,
		});
		expect((await getCatalogAppById(db, first!.app.id))?.name).toBe("Pipewise");
	});
});
