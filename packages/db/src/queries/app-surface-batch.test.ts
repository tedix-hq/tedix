import { DatabaseSync } from "node:sqlite";
import { getColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { configureIdentityRoutingCache } from "../identity-routing-cache";
import { apps } from "../schema/apps";
import { appCatalog } from "../schema/catalog";
import {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
} from "../schema/catalog-mcp";
import { appToolCspDomains } from "../schema/configuration";
import { connectionInstances } from "../schema/connection-instances";
import { policyPacks } from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { providerInstallations } from "../schema/provider-installations";
import { appTools } from "../schema/tools";
import { createD1Facade } from "../test/d1-facade";
import { getAggregateAllowedSourceOrganizationIds } from "./app-aggregate-sources";
import {
	type AppSurfaceRequest,
	getAppBySlugWithTools,
	getAppsBySlugsWithTools,
} from "./app-records";

function ddlFor(table: SQLiteTable): string {
	const columns = Object.values(getColumns(table)).map(
		(column) =>
			`"${column.name}" ${column.getSQLType()}${column.primary ? " PRIMARY KEY" : ""}`,
	);
	return `CREATE TABLE ${getTableName(table)} (${columns.join(", ")});`;
}

const DDL = [
	appCatalog,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
	appCatalogMcpPrompts,
	appToolCspDomains,
	appTools,
	apps,
	connectionInstances,
	organizations,
	providerInstallations,
	policyPacks,
]
	.map((table) => ddlFor(table as SQLiteTable))
	.join("\n");

function fixture(onPrepare?: (sql: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(DDL);
	// The facade enforces the D1 bind ceiling, unique output names and transaction rules.
	const client = createDbClient(createD1Facade(sqlite, { onPrepare }));
	return { client, sqlite };
}

function surfaceFixture(extraToolCount = 0, onPrepare?: (sql: string) => void) {
	const { client, sqlite } = fixture(onPrepare);
	sqlite.exec(`
		INSERT INTO apps (id, slug, name) VALUES
			('app-alpha', 'alpha', 'Alpha'),
			('app-beta', 'beta', 'Beta'),
			('app-gamma', 'gamma', 'Gamma');
		INSERT INTO app_tools (id, app_id, tool_id, enabled, sort_order, config) VALUES
			('t-beta-2', 'app-beta', 'second', 1, 2, '{"endpoint":"catalog/list"}'),
			('t-beta-1', 'app-beta', 'first', 1, 1, '{"endpoint":"skills/list"}'),
			('t-beta-off', 'app-beta', 'disabled', 0, 0, '{"endpoint":"skills/list"}'),
			('t-alpha-1', 'app-alpha', 'only', 1, 1, '{}');
	`);
	const insertTool = sqlite.prepare(
		"INSERT INTO app_tools (id, app_id, tool_id, enabled, sort_order, config) VALUES (?, 'app-beta', ?, 1, ?, '{}')",
	);
	const toolIds = Array.from({ length: extraToolCount }, (_, index) => {
		const toolId = `extra_${index}`;
		insertTool.run(`t-beta-${toolId}`, toolId, index + 10);
		return toolId;
	});
	return { client, sqlite, toolIds };
}

describe("getAppsBySlugsWithTools", () => {
	it("keeps request order and independent tool selections without the routing cache ledger", async () => {
		const { client, sqlite } = surfaceFixture();
		configureIdentityRoutingCache(client, {
			get: async () => null,
			put: async () => {},
		});
		sqlite.exec(`
			INSERT INTO app_tool_csp_domains (id, app_tool_id, domain_type, domain_url, active) VALUES
				('csp-first', 't-beta-1', 'connect', 'https://first.example', 1),
				('csp-second', 't-beta-2', 'resource', 'https://second.example', 0),
				('csp-foreign', 't-alpha-1', 'connect', 'https://foreign.example', 1);
		`);
		const results = await getAppsBySlugsWithTools(client, [
			{ slug: "beta", toolIds: ["second"] },
			{ slug: "missing" },
			{ slug: "gamma" },
			{ slug: "beta" },
			{ slug: "beta", endpointPrefixes: ["skills"] },
		]);
		expect(
			results.map((result) =>
				result
					? [result.app.slug, result.tools.map((tool) => tool.toolId)]
					: null,
			),
		).toEqual([
			["beta", ["second"]],
			null,
			["gamma", []],
			["beta", ["first", "second"]],
			["beta", ["first"]],
		]);
		expect(results[0]?.tools[0]?.toolCspDomains).toEqual([
			{
				toolId: "second",
				domainType: "resource",
				domainUrl: "https://second.example",
				active: false,
			},
		]);
	});

	it("keeps compact contracts and full definitions separate in the same batch", async () => {
		const { client, sqlite } = surfaceFixture();
		const schema = {
			type: "object",
			properties: { recordId: { type: "string" } },
			description: "x".repeat(100_000),
		};
		const large = JSON.stringify(schema);
		sqlite
			.prepare(
				"UPDATE app_tools SET input_schema = ?, output_schema = ?, output_template = ?, review_diff = ? WHERE id = 't-beta-1'",
			)
			.run(large, large, large, large);
		const [contract, withoutSize, definition] = await getAppsBySlugsWithTools(
			client,
			[
				{ slug: "beta", toolIds: ["first"], projection: "contract" },
				{
					slug: "beta",
					toolIds: ["first"],
					projection: "contract",
					schemaChars: false,
				},
				{ slug: "beta", toolIds: ["first"] },
			],
		);
		expect(contract?.tools).toMatchObject([
			{
				inputSchemaChars: large.length,
				outputSchema: null,
				outputTemplate: null,
				reviewDiff: null,
			},
		]);
		expect(contract?.tools[0]?.inputSchema).toEqual({ type: "object" });
		expect(withoutSize?.tools).toMatchObject([
			{ inputSchema: { type: "object" } },
		]);
		expect(withoutSize?.tools[0]?.inputSchemaChars).toBeUndefined();
		expect(definition?.tools[0]?.inputSchema).toEqual(schema);
	});

	it("skips CSP reads for compact contracts and all tool reads for metadata only", async () => {
		const statements: string[] = [];
		const { client } = surfaceFixture(0, (sql) => statements.push(sql));
		await getAppsBySlugsWithTools(client, [
			{ slug: "beta", projection: "contract" },
		]);
		expect(statements.join("\n")).not.toContain("app_tool_csp_domains");

		statements.length = 0;
		const [surface] = await getAppsBySlugsWithTools(client, [
			{ slug: "beta", projection: "contract", includeTools: false },
		]);
		expect(surface).toMatchObject({ app: { slug: "beta" }, tools: [] });
		expect(statements.join("\n")).not.toMatch(/app_tools|app_tool_csp_domains/);
	});

	it("hydrates a large app and resolves oversized selections within D1's bind ceiling", async () => {
		const { client, toolIds } = surfaceFixture(1898);
		const selectedIds = toolIds.slice(0, 105);
		const [all, selected] = await getAppsBySlugsWithTools(client, [
			{ slug: "beta" },
			{ slug: "beta", toolIds: selectedIds },
		]);
		expect(all?.tools).toHaveLength(1900);
		expect(selected?.tools.map((tool) => tool.toolId)).toEqual(selectedIds);
		const single = await getAppBySlugWithTools(client, "beta", {
			toolIds: selectedIds,
		});
		expect(single?.tools.map((tool) => tool.toolId)).toEqual(selectedIds);
	});

	it("hydrates catalog data and applies connection limits per organization", async () => {
		const { client, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO organizations (id, name, slug, metadata) VALUES
				('org-one', 'One', 'one', '{"connectionResourceLimits":{"crm":[]}}'),
				('org-two', 'Two', 'two', null);
			INSERT INTO connection_instances (id, provider_id, owner_user_id, organization_id, label, token_ids) VALUES
				('inst-one', 'crm', 'user', 'org-one', 'One', '[]'),
				('inst-two', 'crm', 'user', 'org-two', 'Two', '[]');
			INSERT INTO app_catalog (id) VALUES ('catalog-two');
			INSERT INTO app_catalog_mcp_prompts (id, catalog_app_id, prompt_name)
				VALUES ('prompt-two', 'catalog-two', 'summarize');
			INSERT INTO apps (id, organization_id, slug, name, catalog_app_id) VALUES
				('app-one', 'org-one', 'one', 'One', null),
				('app-two', 'org-two', 'two', 'Two', 'catalog-two');
		`);
		const insertTool = sqlite.prepare(
			"INSERT INTO app_tools (id, app_id, tool_id, enabled, sort_order, config) VALUES (?, ?, ?, 1, ?, ?)",
		);
		for (const [own, foreign] of [
			["one", "two"],
			["two", "one"],
		] as const) {
			const connections = [
				{ toolId: "user_scoped", instance: own, credentialScope: "user" },
				{ toolId: "own_instance", instance: own },
				{ toolId: "foreign_instance", instance: foreign },
				{ toolId: "missing_instance", instance: "absent" },
			];
			insertTool.run(`${own}-plain`, `app-${own}`, "plain", 0, "{}");
			for (const [index, connection] of connections.entries()) {
				const config = JSON.stringify({
					auth: {
						type: "connection",
						connectionId: "crm",
						connectionInstanceId: `inst-${connection.instance}`,
						credentialScope: connection.credentialScope,
					},
				});
				insertTool.run(
					`${own}-${connection.toolId}`,
					`app-${own}`,
					connection.toolId,
					index + 1,
					config,
				);
			}
		}
		const results = await getAppsBySlugsWithTools(client, [
			{ slug: "one" },
			{ slug: "two" },
		]);
		expect(
			results.map((surface) => surface?.tools.map((tool) => tool.toolId)),
		).toEqual([
			["plain", "user_scoped"],
			["plain", "user_scoped", "own_instance"],
		]);
		expect(results[1]).toMatchObject({
			catalogMcp: { id: "catalog-two" },
			catalogPrompts: [{ id: "prompt-two" }],
		});
	});

	it("returns an empty batch without touching the database", async () => {
		const { client } = fixture(() => {
			throw new Error("An empty batch must not query the database");
		});
		expect(await getAppsBySlugsWithTools(client, [])).toEqual([]);
	});
});

const PROXY_ID = "3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const BASE_ID = "7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d";
const FOREIGN_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

function ownershipFixture() {
	const { client, sqlite } = fixture();
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-acme', 'Acme', 'acme'),
			('org-sample', 'Sample', 'sample'),
			('org-platform', 'Platform', 'tedix');
		INSERT INTO apps (id, organization_id, slug, name) VALUES
			('${PROXY_ID}', 'org-acme', 'crm-acme-renamed', 'CRM'),
			('${BASE_ID}', 'org-platform', 'crm', 'CRM'),
			('${FOREIGN_ID}', 'org-sample', 'sample-private', 'Private');
		INSERT INTO policy_packs (id, name, slug, scope, target, status, version, published_at, published_by, definition)
			VALUES ('trust', 'Trust', 'installation-trust', 'system', 'shared', 'active', 1, '2026-01-01T00:00:00.000Z', 'operator',
				'{"installationTrust":{"version":1,"aggregate":{"sharedSourceOrganizationIds":["org-platform"],"aggregateHostOrganizationIds":["org-platform"]}}}');
	`);
	return { client, sqlite };
}

describe("aggregate app ownership", () => {
	it("resolves stale links by ID without permitting a denied ID to fall back to its slug", async () => {
		const { client } = ownershipFixture();
		const results = await getAppsBySlugsWithTools(client, [
			{ slug: "crm-acme", appId: PROXY_ID, hostOrganizationId: "org-acme" },
			{ slug: "crm" },
			{ slug: "crm", appId: FOREIGN_ID, hostOrganizationId: "org-acme" },
			{ slug: "crm", appId: BASE_ID },
		]);
		expect(
			results.map((result) =>
				result ? [result.app.id, result.app.slug] : null,
			),
		).toEqual([[PROXY_ID, "crm-acme-renamed"], [BASE_ID, "crm"], null, null]);
	});

	it("applies tenant scope to slug and ID requests as trust and provider grants change", async () => {
		const { client, sqlite } = ownershipFixture();
		const requests = [
			{ slug: "sample-private", hostOrganizationId: "org-sample" },
			{ slug: "sample-private", hostOrganizationId: "org-acme" },
			{ slug: "x", appId: FOREIGN_ID, hostOrganizationId: "org-acme" },
			{ slug: "crm", hostOrganizationId: "org-acme" },
			{ slug: "crm", appId: BASE_ID, hostOrganizationId: "org-acme" },
			{ slug: "x", appId: FOREIGN_ID, hostOrganizationId: "org-platform" },
		];
		const resolvedIds = async () =>
			(await getAppsBySlugsWithTools(client, requests)).map(
				(row) => row?.app.id ?? null,
			);
		expect(await resolvedIds()).toEqual([
			FOREIGN_ID,
			null,
			null,
			BASE_ID,
			BASE_ID,
			FOREIGN_ID,
		]);

		sqlite.exec(`
			DELETE FROM policy_packs;
			INSERT INTO provider_installations (id, provider_organization_id, provider_app_id, customer_organization_id, status)
				VALUES ('provider-grant', 'org-sample', '${FOREIGN_ID}', 'org-acme', 'paused');
		`);
		expect(await resolvedIds()).toEqual([
			FOREIGN_ID,
			null,
			null,
			null,
			null,
			null,
		]);

		sqlite.exec("UPDATE provider_installations SET status = 'active'");
		expect(await resolvedIds()).toEqual([
			FOREIGN_ID,
			FOREIGN_ID,
			FOREIGN_ID,
			null,
			null,
			null,
		]);
	});

	it.each(["slug", "appId"] as const)(
		"resolves a maximum-size %s batch within D1's bind ceiling",
		async (lookup) => {
			const { client } = ownershipFixture();
			const target: AppSurfaceRequest =
				lookup === "slug"
					? { slug: "crm" }
					: {
							slug: "crm-acme",
							appId: PROXY_ID,
							hostOrganizationId: "org-acme",
						};
			const requests: AppSurfaceRequest[] = Array.from(
				{ length: 49 },
				(_, index) => ({
					slug: `missing-${index}`,
					[lookup]: `missing-${index}`,
					hostOrganizationId: `org-host-${index}`,
					toolIds: ["a", "b", "c"],
				}),
			);
			const results = await getAppsBySlugsWithTools(client, [
				...requests,
				target,
			]);
			expect(results.map((row) => row?.app.id ?? null)).toEqual([
				...Array(49).fill(null),
				target.appId ?? BASE_ID,
			]);
		},
	);

	it("resolves more candidate organizations than D1 can bind as individual parameters", async () => {
		const { client, sqlite } = ownershipFixture();
		sqlite.exec(`
			INSERT INTO provider_installations (id, provider_organization_id, customer_organization_id, status)
				VALUES ('provider-grant', 'org-sample', 'org-acme', 'active');
		`);
		const sources = [
			"org-acme",
			"org-platform",
			...Array.from({ length: 110 }, (_, index) => `org-unrelated-${index}`),
			"org-sample",
		];
		expect(
			await getAggregateAllowedSourceOrganizationIds(
				client,
				"org-acme",
				sources,
			),
		).toEqual(new Set(["org-acme", "org-platform", "org-sample"]));
	});
});
