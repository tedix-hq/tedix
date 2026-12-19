// @ts-nocheck - package test type dependencies are not part of the db tsconfig.
import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { apps } from "../../schema/apps";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getCatalogAppById, updateCatalogApp } from "./get-app";
import { syncCatalogAppFromStore } from "./upsert-sync";
import {
	applyCatalogPlainSlugReassignment,
	type ClassifyCatalogInstallability,
	planCatalogPlainSlugReassignment,
	rankVendorSiblings,
} from "./vendor-siblings";

function migratedDb(options?: Parameters<typeof createD1Facade>[1]): DbClient {
	return createDbClient(createD1Facade(createMigratedSqlite(), options));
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
		const db = migratedDb();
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
		const db = migratedDb();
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
		const db = migratedDb();
		const { brokered } = await seedVendor(db);
		const now = new Date().toISOString();
		await db.insert(organizations).values({
			id: "org-fictional",
			name: "Fictional Co",
			slug: "fictional-co",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(apps).values({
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
		let armed = false;
		const db = migratedDb({
			onPrepare(query, raw) {
				if (!armed || !/not exists/i.test(query)) return;
				armed = false;
				// A rival takes the plain slug just before the winner claims it.
				raw.exec(`
					INSERT INTO app_catalog (id, slug, name, connector_type, last_synced_at, status)
					VALUES ('rival', 'pipewise', 'Rival', 'MCP', '2026-01-01T00:00:00Z', 'ENABLED')
				`);
			},
		});
		const { brokered, runnable } = await seedVendor(db);
		const plan = await planCatalogPlainSlugReassignment(db, request);
		armed = true;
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
		const db = migratedDb();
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
		const db = migratedDb();
		const first = await syncCatalogAppFromStore(db, officialListing);
		await syncCatalogAppFromStore(db, {
			...officialListing,
			name: lookalikeName,
		});
		expect((await getCatalogAppById(db, first!.app.id))?.name).toBe("Pipewise");
	});
});
