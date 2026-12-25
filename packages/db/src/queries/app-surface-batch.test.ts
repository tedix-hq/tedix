import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { configureIdentityRoutingCache } from "../identity-routing-cache";
import { getAggregateAllowedSourceOrganizationIds } from "./app-aggregate-sources";
import {
	type AppSurfaceRequest,
	getAppByUniqueSlugWithTools,
	getAppsBySlugsWithTools,
} from "./app-records";
import { isAppSlugTaken } from "./app-reference-maintenance";
import { getAppByUniqueSlug } from "./app-reference-metadata";

async function fixture(observe?: (sql: string) => void) {
	const { db: client, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	return { client, engine };
}

async function surfaceFixture(
	extraToolCount = 0,
	onPrepare?: (sql: string) => void,
) {
	const { client, engine } = await fixture(onPrepare);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-surface', 'Surface', 'surface');
		INSERT INTO apps (id, organization_id, slug, name) VALUES
			('app-alpha', 'org-surface', 'alpha', 'Alpha'),
			('app-beta', 'org-surface', 'beta', 'Beta'),
			('app-gamma', 'org-surface', 'gamma', 'Gamma');
		INSERT INTO app_tools (id, app_id, tool_id, tool_type_id, title, enabled, sort_order, config) VALUES
			('t-beta-2', 'app-beta', 'second', 'rpc', 'Second', true, 2, '{"endpoint":"catalog/list"}'),
			('t-beta-1', 'app-beta', 'first', 'rpc', 'First', true, 1, '{"endpoint":"skills/list"}'),
			('t-beta-off', 'app-beta', 'disabled', 'rpc', 'Disabled', false, 0, '{"endpoint":"skills/list"}'),
			('t-alpha-1', 'app-alpha', 'only', 'rpc', 'Only', true, 1, '{}');
	`);
	const toolIds = Array.from(
		{ length: extraToolCount },
		(_, index) => "extra_" + index,
	);
	await engine.query(
		"INSERT INTO app_tools (id, app_id, tool_id, tool_type_id, title, sort_order) SELECT 't-beta-extra_' || i, 'app-beta', 'extra_' || i, 'rpc', 'extra_' || i, i + 10 FROM generate_series(0, $1::int - 1) AS i",
		[extraToolCount],
	);
	return { client, engine, toolIds };
}

describe("getAppsBySlugsWithTools", () => {
	it("keeps request order and independent tool selections without the routing cache ledger", async () => {
		const { client, engine } = await surfaceFixture();
		configureIdentityRoutingCache(client, {
			get: async () => null,
			put: async () => {},
		});
		await engine.exec(`
			INSERT INTO app_tool_csp_domains (id, app_tool_id, domain_type, domain_url, active) VALUES
				('csp-first', 't-beta-1', 'connect', 'https://first.example', true),
				('csp-second', 't-beta-2', 'resource', 'https://second.example', false),
				('csp-foreign', 't-alpha-1', 'connect', 'https://foreign.example', true);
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
		const { client, engine } = await surfaceFixture();
		const schema = {
			type: "object",
			properties: { recordId: { type: "string" } },
			description: "x".repeat(100_000),
		};
		const large = JSON.stringify(schema);
		await engine.query(
			"UPDATE app_tools SET input_schema = $1::jsonb, output_schema = $1::jsonb, output_template = $2, review_diff = $1::jsonb WHERE id = 't-beta-1'",
			[large, large],
		);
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
		const { client } = await surfaceFixture(0, (sql) => statements.push(sql));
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

	it("names the owning organization of a mounting app, and its CMS site only within that organization", async () => {
		const { client, engine } = await surfaceFixture();
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-other', 'Other', 'other');
			UPDATE apps SET metadata = '{"mcpConfig":{"aggregateApps":[{"slug":"cms"}]}}' WHERE id IN ('app-alpha', 'app-beta', 'app-gamma');
			INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url, authoring_app_id) VALUES
				('site-alpha', 'org-surface', 'long-site-name', 'Alpha', 'https://alpha.example', 'app-alpha'),
				('site-foreign', 'org-other', 'foreign', 'Foreign', 'https://foreign.example', 'app-beta');
		`);
		const surfaces = await getAppsBySlugsWithTools(client, [
			{ slug: "alpha", projection: "contract" },
			{ slug: "beta" },
			{ slug: "gamma" },
		]);
		expect(
			surfaces.map((surface) => [surface?.organizationSlug, surface?.cmsSite]),
		).toEqual([
			["surface", "long-site-name"],
			["surface", null],
			["surface", null],
		]);
	});

	it("hydrates a large app and resolves oversized selections", async () => {
		const { client, toolIds } = await surfaceFixture(1898);
		const selectedIds = toolIds.slice(0, 105);
		const [all, selected] = await getAppsBySlugsWithTools(client, [
			{ slug: "beta" },
			{ slug: "beta", toolIds: selectedIds },
		]);
		expect(all?.tools).toHaveLength(1900);
		expect(selected?.tools.map((tool) => tool.toolId)).toEqual(selectedIds);
		const single = await getAppByUniqueSlugWithTools(client, "beta", {
			toolIds: selectedIds,
		});
		expect(single?.tools.map((tool) => tool.toolId)).toEqual(selectedIds);
	});

	it("hydrates catalog data and applies connection limits per organization", async () => {
		const { client, engine } = await fixture();
		await engine.exec(`
			INSERT INTO organizations (id, name, slug, metadata) VALUES
				('org-one', 'One', 'one', '{"connectionResourceLimits":{"crm":[]}}'),
				('org-two', 'Two', 'two', null);
			INSERT INTO connection_instances (id, provider_id, owner_user_id, organization_id, label, token_ids, created_at, updated_at) VALUES
				('inst-one', 'crm', 'user', 'org-one', 'One', '[]', 'now', 'now'),
				('inst-two', 'crm', 'user', 'org-two', 'Two', '[]', 'now', 'now');
			INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at) VALUES ('catalog-two', 'Catalog', 'mcp', 'now');
			INSERT INTO catalog.app_catalog_mcp_prompts (id, catalog_app_id, prompt_name, detected_at, last_seen_at)
				VALUES ('prompt-two', 'catalog-two', 'summarize', 'now', 'now');
			INSERT INTO apps (id, organization_id, slug, name, catalog_app_id) VALUES
				('app-one', 'org-one', 'one', 'One', null),
				('app-two', 'org-two', 'two', 'Two', 'catalog-two');
		`);
		const insertTool = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO app_tools (id, app_id, tool_id, tool_type_id, title, sort_order, config) VALUES ($1, $2, $3, 'rpc', $3, $4, $5::jsonb)",
				params,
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
			await insertTool(`${own}-plain`, `app-${own}`, "plain", 0, "{}");
			for (const [index, connection] of connections.entries()) {
				const config = JSON.stringify({
					auth: {
						type: "connection",
						connectionId: "crm",
						connectionInstanceId: `inst-${connection.instance}`,
						credentialScope: connection.credentialScope,
					},
				});
				await insertTool(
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

	it("isolates and orders visible catalog entries for each app and its alias", async () => {
		const { client, engine } = await fixture();
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-catalog', 'Catalog', 'catalog');
			INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at) VALUES
				('catalog-one', 'One', 'mcp', '2026-10-21'),
				('catalog-two', 'Two', 'mcp', '2026-10-21');
			INSERT INTO apps (id, organization_id, slug, name, catalog_app_id) VALUES
				('app-one', 'org-catalog', 'one', 'One', 'catalog-one'),
				('app-two', 'org-catalog', 'two', 'Two', 'catalog-two'),
				('app-alias', 'org-catalog', 'alias', 'Alias', 'catalog-two');
		`);
		// Both catalogs reuse the same natural keys and insert them out of order.
		for (const catalogId of ["catalog-one", "catalog-two"]) {
			await engine.exec(`
				INSERT INTO catalog.app_catalog_mcp_resources (id, catalog_app_id, uri, removed_at, detected_at, last_seen_at) VALUES
					('${catalogId}-resource-zeta', '${catalogId}', 'fictional://zeta', NULL, '2026-10-21', '2026-10-21'),
					('${catalogId}-resource-removed', '${catalogId}', 'fictional://removed', '2026-10-22', '2026-10-21', '2026-10-21'),
					('${catalogId}-resource-alpha', '${catalogId}', 'fictional://alpha', NULL, '2026-10-21', '2026-10-21');
				INSERT INTO catalog.app_catalog_mcp_resource_templates (id, catalog_app_id, name, uri_template, removed_at, detected_at, last_seen_at) VALUES
					('${catalogId}-template-zeta', '${catalogId}', 'zeta', 'fictional://first/{id}', NULL, '2026-10-21', '2026-10-21'),
					('${catalogId}-template-removed', '${catalogId}', 'removed', 'fictional://removed/{id}', '2026-10-22', '2026-10-21', '2026-10-21'),
					('${catalogId}-template-alpha', '${catalogId}', 'alpha', 'fictional://last/{id}', NULL, '2026-10-21', '2026-10-21');
				INSERT INTO catalog.app_catalog_mcp_prompts (id, catalog_app_id, prompt_name, removed_at, detected_at, last_seen_at) VALUES
					('${catalogId}-prompt-zeta', '${catalogId}', 'zeta', NULL, '2026-10-21', '2026-10-21'),
					('${catalogId}-prompt-removed', '${catalogId}', 'removed', '2026-10-22', '2026-10-21', '2026-10-21'),
					('${catalogId}-prompt-alpha', '${catalogId}', 'alpha', NULL, '2026-10-21', '2026-10-21');
			`);
		}

		const requests = [
			["two", "catalog-two"],
			["one", "catalog-one"],
			["alias", "catalog-two"],
		] as const;
		const results = await getAppsBySlugsWithTools(
			client,
			requests.map(([slug]) => ({ slug, includeTools: false })),
		);
		expect(results).toMatchObject(
			requests.map(([slug, catalogId]) => ({
				app: { slug },
				catalogMcp: { id: catalogId },
				catalogResources: [
					{ id: `${catalogId}-resource-alpha`, uri: "fictional://alpha" },
					{ id: `${catalogId}-resource-zeta`, uri: "fictional://zeta" },
				],
				catalogResourceTemplates: [
					{
						id: `${catalogId}-template-alpha`,
						uriTemplate: "fictional://last/{id}",
					},
					{
						id: `${catalogId}-template-zeta`,
						uriTemplate: "fictional://first/{id}",
					},
				],
				catalogPrompts: [
					{ id: `${catalogId}-prompt-alpha`, promptName: "alpha" },
					{ id: `${catalogId}-prompt-zeta`, promptName: "zeta" },
				],
			})),
		);
	});

	it("returns an empty batch without touching the database", async () => {
		const { client } = await fixture(() => {
			throw new Error("An empty batch must not query the database");
		});
		expect(await getAppsBySlugsWithTools(client, [])).toEqual([]);
	});
});

const PROXY_ID = "3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
const BASE_ID = "7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d";
const FOREIGN_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

async function ownershipFixture() {
	const { client, engine } = await fixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-acme', 'Acme', 'acme'),
			('org-sample', 'Sample', 'sample'),
			('org-platform', 'Platform', 'tedix');
		INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview) VALUES ('grant-key', 'org-sample', 'Grant key', 'fixture-grant', 'grant');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES ('grant-workspace', 'org-acme', 'Grant workspace', 'user', 'test');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('grant-tedi', 'org-acme', 'Grant tedi', 'grant');
		INSERT INTO apps (id, organization_id, slug, name) VALUES
			('${PROXY_ID}', 'org-acme', 'crm-acme-renamed', 'CRM'),
			('${BASE_ID}', 'org-platform', 'crm', 'CRM'),
			('${FOREIGN_ID}', 'org-sample', 'sample-private', 'Private');
		INSERT INTO policy_packs (id, name, slug, scope, target, status, version, published_at, published_by, definition)
			VALUES ('trust', 'Trust', 'installation-trust', 'system', 'shared', 'active', 1, '2026-01-01T00:00:00.000Z', 'operator',
				'{"installationTrust":{"version":1,"aggregate":{"sharedSourceOrganizationIds":["org-platform"],"aggregateHostOrganizationIds":["org-platform"]}}}');
	`);
	return { client, engine };
}

describe("aggregate app ownership", () => {
	it("resolves stale links by ID without permitting a denied ID to fall back to its slug", async () => {
		const { client } = await ownershipFixture();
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

	it("never picks one of several organizations' apps for a shared slug", async () => {
		const { client, engine } = await ownershipFixture();
		await engine.exec(`
			INSERT INTO apps (id, organization_id, slug, name) VALUES
				('crm-sample', 'org-sample', 'crm', 'Sample CRM');
		`);
		const resolved = async (hostOrganizationId?: string) =>
			(
				await getAppsBySlugsWithTools(client, [
					{ slug: "crm", hostOrganizationId },
				])
			)[0]?.app.id ?? null;
		// The host's own app, else the only one its trust rules allow.
		expect(await resolved("org-sample")).toBe("crm-sample");
		expect(await resolved("org-acme")).toBe(BASE_ID);
		expect(await resolved()).toBeNull();

		await expect(getAppByUniqueSlug(client, "crm")).rejects.toThrow(
			"more than one organization",
		);
		await expect(getAppByUniqueSlugWithTools(client, "crm")).rejects.toThrow(
			"more than one organization",
		);
		expect((await getAppByUniqueSlug(client, "sample-private"))?.id).toBe(
			FOREIGN_ID,
		);
		expect(await isAppSlugTaken(client, "CRM")).toBe(true);
		expect(
			await isAppSlugTaken(client, "sample-private", {
				exceptOrganizationId: "org-sample",
			}),
		).toBe(false);
	});

	it("applies tenant scope to slug and ID requests as trust and provider grants change", async () => {
		const { client, engine } = await ownershipFixture();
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

		await engine.exec(`
			DELETE FROM policy_packs;
			INSERT INTO provider_installations (id, provider_organization_id, provider_app_id, provider_api_key_id, customer_organization_id, primary_workspace_id, primary_tedi_id, external_tenant_id, allowed_origin, host_tenant_argument, host_tenant_namespace, provisioned_by, status)
				VALUES ('provider-grant', 'org-sample', '${FOREIGN_ID}', 'grant-key', 'org-acme', 'grant-workspace', 'grant-tedi', 'external', 'https://example.test', 'tenant', 'sample', 'test', 'paused');
		`);
		expect(await resolvedIds()).toEqual([
			FOREIGN_ID,
			null,
			null,
			null,
			null,
			null,
		]);

		await engine.exec("UPDATE provider_installations SET status = 'active'");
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
		"resolves a maximum-size %s batch",
		async (lookup) => {
			const { client } = await ownershipFixture();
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

	it("resolves more than 100 candidate organizations", async () => {
		const { client, engine } = await ownershipFixture();
		await engine.exec(`
			INSERT INTO provider_installations (id, provider_organization_id, provider_app_id, provider_api_key_id, customer_organization_id, primary_workspace_id, primary_tedi_id, external_tenant_id, allowed_origin, host_tenant_argument, host_tenant_namespace, provisioned_by, status)
				VALUES ('provider-grant', 'org-sample', '${FOREIGN_ID}', 'grant-key', 'org-acme', 'grant-workspace', 'grant-tedi', 'external', 'https://example.test', 'tenant', 'sample', 'test', 'active');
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
