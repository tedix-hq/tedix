import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps as schemaApps } from "../../schema/apps";
import { organizations } from "../../schema/organizations";
import { createMigratedPostgres } from "../../test/test-postgres";
import { checkCatalogIntegrity } from "./catalog-integrity";
import { normalizeMcpEndpoint } from "./endpoint-normalization";
import { getCatalogAppById } from "./get-app";
import { mergeCatalogApps } from "./merge";
import { getCatalogStoreListings } from "./store-listings";
import type { SyncCatalogAppInput } from "./sync-input";
import { syncCatalogAppFromStore } from "./upsert-sync";

const officialGitHub = {
	source: "official",
	sourceAppId: "https://api.githubcopilot.com/mcp/",
	name: "GitHub",
	connectorType: "MCP",
	baseUrl: "https://api.githubcopilot.com/mcp/",
	website: "https://github.com",
	developer: "GitHub",
} satisfies SyncCatalogAppInput;

const brokeredGitHub = {
	source: "chatgpt",
	sourceAppId: "connector_github",
	name: "GitHub",
	connectorType: "SERVICE",
	website: "https://github.com",
} satisfies SyncCatalogAppInput;

const mail = {
	source: "official",
	sourceAppId: "https://mcp.webmail.example/mcp",
	name: "Example Mail",
	connectorType: "MCP",
	baseUrl: "https://mcp.webmail.example/mcp",
	website: "https://webmail.example",
} satisfies SyncCatalogAppInput;

const drive = {
	source: "chatgpt",
	sourceAppId: "connector_drive",
	name: "Example Drive",
	connectorType: "SERVICE",
	website: mail.website,
} satisfies SyncCatalogAppInput;

const template = {
	source: "claude",
	sourceAppId: "claude_dir_ledgerly_a",
	name: "Ledgerly",
	connectorType: "MCP",
	baseUrl: "{url}",
	website: "https://ledgerly.example",
} satisfies SyncCatalogAppInput;

describe("normalizeMcpEndpoint", () => {
	it("normalizes the URL without losing routing parameters", () => {
		expect(
			normalizeMcpEndpoint(
				"http://MCP.EXAMPLE.COM/custom/?site=public&org=acme#ignored",
			),
		).toBe("https://mcp.example.com/custom?org=acme&site=public");
	});

	it("does not give an endpoint identity to a URL template", () => {
		expect(normalizeMcpEndpoint("https://{tenant}.example.com/mcp")).toBeNull();
	});
});

describe("connector canonicalization", () => {
	let db: DbClient;
	let close: () => Promise<void>;
	beforeEach(async () => {
		({ db, close } = await createMigratedPostgres());
	});
	afterEach(() => close());

	it("attaches endpoint-less listings without replacing the runnable connector", async () => {
		const canonical = (await syncCatalogAppFromStore(db, officialGitHub))!.app;
		await syncCatalogAppFromStore(db, {
			...brokeredGitHub,
			name: " GITHUB ",
			website: "https://www.github.com/",
			developer: "OpenAI",
		});
		await syncCatalogAppFromStore(db, {
			...brokeredGitHub,
			sourceAppId: "connector_github_mcp",
			connectorType: "MCP",
		});

		expect(await getCatalogAppById(db, canonical.id)).toMatchObject({
			connectorType: "MCP",
			mcpEndpointNormalized: "https://api.githubcopilot.com/mcp",
			developer: "GitHub",
		});
		const listings = await getCatalogStoreListings(db, canonical.id);
		expect(listings.map((listing) => listing.sourceAppId).sort()).toEqual(
			[
				officialGitHub.sourceAppId,
				brokeredGitHub.sourceAppId,
				"connector_github_mcp",
			].sort(),
		);
	});

	it("does not attach an endpoint-less listing on a name or domain match alone", async () => {
		const canonical = (await syncCatalogAppFromStore(db, mail))!.app;
		const sameDomain = (await syncCatalogAppFromStore(db, drive))!.app;
		const sameName = (await syncCatalogAppFromStore(db, {
			...drive,
			sourceAppId: "connector_other_mail",
			name: mail.name,
			website: "https://mail.example",
		}))!.app;

		expect(sameDomain.id).not.toBe(canonical.id);
		expect(sameName.id).not.toBe(canonical.id);
	});

	it("keeps multiple same-store listings for equivalent endpoint URLs", async () => {
		const first = (await syncCatalogAppFromStore(db, {
			source: "chatgpt",
			sourceAppId: "asdk_app_aws_data",
			name: "AWS Data Analytics",
			connectorType: "MCP",
			baseUrl: "https://aws.example.com/mcp?org=acme&site=public",
		}))!.app;
		await syncCatalogAppFromStore(db, {
			source: "chatgpt",
			sourceAppId: "asdk_app_aws_core",
			name: "AWS Core",
			connectorType: "MCP",
			baseUrl: "http://AWS.EXAMPLE.COM/mcp/?site=public&org=acme",
		});

		const listings = await getCatalogStoreListings(db, first.id);
		expect(listings.map((listing) => listing.sourceAppId).sort()).toEqual([
			"asdk_app_aws_core",
			"asdk_app_aws_data",
		]);
	});

	it("keeps different routed endpoints of one vendor separate", async () => {
		const first = (await syncCatalogAppFromStore(db, {
			...mail,
			baseUrl: `${mail.baseUrl}?org=acme`,
		}))!.app;
		const second = (await syncCatalogAppFromStore(db, {
			...mail,
			source: "claude",
			sourceAppId: "claude_dir_mail",
			baseUrl: `${mail.baseUrl}?org=other`,
		}))!.app;

		expect(second.id).not.toBe(first.id);
	});

	it("groups same-vendor template listings without hashing the template", async () => {
		const first = (await syncCatalogAppFromStore(db, template))!.app;
		await syncCatalogAppFromStore(db, {
			...template,
			sourceAppId: "claude_dir_ledgerly_b",
			website: "https://www.ledgerly.example/",
		});

		expect(first.mcpEndpointHash).toBeNull();
		const listings = await getCatalogStoreListings(db, first.id);
		expect(listings.map((listing) => listing.sourceAppId).sort()).toEqual([
			"claude_dir_ledgerly_a",
			"claude_dir_ledgerly_b",
		]);
	});

	it("keeps a runnable endpoint when a merged template listing is imported again", async () => {
		const original = (await syncCatalogAppFromStore(db, template))!.app;
		const endpoint = "https://mcp.ledgerly.example/mcp";
		const runnable = (await syncCatalogAppFromStore(db, {
			...template,
			source: "chatgpt",
			sourceAppId: "asdk_app_ledgerly",
			baseUrl: endpoint,
		}))!.app;
		await mergeCatalogApps(db, {
			fromCatalogAppId: original.id,
			intoCatalogAppId: runnable.id,
		});

		const replay = await syncCatalogAppFromStore(db, template);
		expect(replay?.app.id).toBe(runnable.id);
		expect(await getCatalogAppById(db, runnable.id)).toMatchObject({
			baseUrl: endpoint,
			mcpEndpointNormalized: endpoint,
		});
	});

	it("moves the orphan's listing and app reference only when the merge is applied", async () => {
		const orphan = (await syncCatalogAppFromStore(db, brokeredGitHub))!.app;
		const canonical = (await syncCatalogAppFromStore(db, officialGitHub))!.app;
		const apps = coreTable(db, schemaApps);
		await db.insert(coreTable(db, organizations)).values({
			id: "org-fictional",
			name: "Fictional Co",
			slug: "fictional-co",
		});
		await db.insert(apps).values({
			id: "app-built-from-orphan",
			organizationId: "org-fictional",
			name: "GitHub",
			slug: "github",
			catalogAppId: orphan.id,
		});
		const merge = {
			fromCatalogAppId: orphan.id,
			intoCatalogAppId: canonical.id,
		};
		const readAppReference = () =>
			db
				.select({ catalogAppId: apps.catalogAppId })
				.from(apps)
				.where(eq(apps.id, "app-built-from-orphan"));

		await mergeCatalogApps(db, { ...merge, dryRun: true });
		expect(await getCatalogAppById(db, orphan.id)).not.toBeNull();
		expect(await getCatalogStoreListings(db, orphan.id)).toMatchObject([
			{ sourceAppId: brokeredGitHub.sourceAppId },
		]);
		expect(await readAppReference()).toEqual([{ catalogAppId: orphan.id }]);

		await mergeCatalogApps(db, merge);
		expect(await getCatalogAppById(db, orphan.id)).toBeNull();
		const listings = await getCatalogStoreListings(db, canonical.id);
		expect(listings.map((listing) => listing.source).sort()).toEqual([
			"chatgpt",
			"official",
		]);
		expect(await readAppReference()).toEqual([{ catalogAppId: canonical.id }]);
	});

	it("refuses to merge an app into itself", async () => {
		const { id } = (await syncCatalogAppFromStore(db, officialGitHub))!.app;
		await expect(
			mergeCatalogApps(db, { fromCatalogAppId: id, intoCatalogAppId: id }),
		).rejects.toThrow(/into itself/);
	});

	it("reports a brokered connector as mergeable only with a runnable vendor and name match", async () => {
		const orphan = (await syncCatalogAppFromStore(db, brokeredGitHub))!.app;
		await syncCatalogAppFromStore(db, officialGitHub);
		await syncCatalogAppFromStore(db, mail);
		const discoveryOnly = (await syncCatalogAppFromStore(db, drive))!.app;

		const report = await checkCatalogIntegrity(db, { apply: false });
		expect(
			report.issues.filter((issue) => issue.catalogAppId === orphan.id),
		).toMatchObject([
			{
				code: "brokered_service_connector",
				repairAction: "none",
				summary: expect.stringContaining("merge it in as a store listing"),
			},
		]);
		expect(
			report.issues.filter((issue) => issue.catalogAppId === discoveryOnly.id),
		).toMatchObject([
			{
				code: "brokered_service_connector",
				summary: expect.stringContaining("discovery-only"),
			},
		]);
	});
});
