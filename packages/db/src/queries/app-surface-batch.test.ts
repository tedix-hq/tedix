import { DatabaseSync } from "node:sqlite";
import { getColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { apps } from "../schema/apps";
import {
	appCatalog,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
	appCatalogMcpPrompts,
} from "../schema/catalog";
import { appToolCspDomains } from "../schema/configuration";
import { connectionInstances } from "../schema/connection-instances";
import { policyPacks } from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { providerInstallations } from "../schema/provider-installations";
import { appTools } from "../schema/tools";
import { createD1Facade } from "../test/d1-facade";
import {
	getAggregateAllowedSourceOrganizationIds,
	getAppByIdWithToolsForOrganization,
	getAppBySlugWithTools,
	getAppsBySlugsWithTools,
} from "./app-records";

/**
 * `getAppsBySlugsWithTools` is the batched form of `getAppBySlugWithTools`.
 *
 * The MCP aggregate rebuild resolves ~40 apps and was issuing one
 * `apps.getBySlugWithTools` per app; each apps/api invocation pays a
 * per-isolate startup cost, so the fan-out pushed entries past the gateway's
 * per-entry deadline and degraded the surface.
 *
 * The guarantees under test are the ones a caller depends on to replace N calls
 * with one: the result is positionally complete, per-app tool ORDER matches the
 * single-app query, and per-entry tool SELECTION is honoured independently.
 */

function ddlFor(table: SQLiteTable): string {
	const columns = Object.values(getColumns(table));
	const name = getTableName(table);
	const defs = columns.map((column) => {
		const type = column.getSQLType();
		return `"${column.name}" ${type}${column.primary ? " PRIMARY KEY" : ""}`;
	});
	return `CREATE TABLE ${name} (${defs.join(", ")});`;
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

function db(
	extraToolCount = 0,
	roundTripMs = 0,
): {
	client: DbClient;
	sqlite: DatabaseSync;
	statements: () => string[];
	roundTrips: () => number;
} {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	const insertApp = sqlite.prepare(
		"INSERT INTO apps (id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
	);
	const insertTool = sqlite.prepare(
		"INSERT INTO app_tools (id, app_id, tool_id, enabled, sort_order, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	// Three apps. `beta` deliberately has its tools inserted in an order that
	// does NOT match sort_order, so a batched query that forgets to sort would
	// return them the wrong way round.
	for (const slug of ["alpha", "beta", "gamma"]) {
		insertApp.run(`app-${slug}`, slug, slug, "2026-07-31", "2026-07-31");
	}
	insertTool.run(
		"t-beta-2",
		"app-beta",
		"second",
		1,
		2,
		JSON.stringify({ endpoint: "catalog/list" }),
		"2026-07-31",
		"2026-07-31",
	);
	for (let index = 0; index < extraToolCount; index += 1) {
		insertTool.run(
			`t-beta-extra-${index}`,
			"app-beta",
			`extra_${index}`,
			1,
			index + 10,
			JSON.stringify({ endpoint: `extra/list${index}` }),
			"2026-07-31",
			"2026-07-31",
		);
	}
	insertTool.run(
		"t-beta-1",
		"app-beta",
		"first",
		1,
		1,
		JSON.stringify({ endpoint: "skills/list" }),
		"2026-07-31",
		"2026-07-31",
	);
	insertTool.run(
		"t-beta-off",
		"app-beta",
		"disabled",
		0,
		0,
		JSON.stringify({ endpoint: "skills/list" }),
		"2026-07-31",
		"2026-07-31",
	);
	insertTool.run(
		"t-alpha-1",
		"app-alpha",
		"only",
		1,
		1,
		JSON.stringify({ endpoint: "skills/list" }),
		"2026-07-31",
		"2026-07-31",
	);
	// `gamma` exists but has no tools at all.

	const statements: string[] = [];
	const facade = createD1Facade(sqlite);
	let batchDepth = 0;
	// A batch is one round trip; so is every statement executed outside one.
	let roundTrips = 0;
	const counted = new Proxy(facade as object, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (prop === "batch" && typeof value === "function") {
				return async (...args: unknown[]) => {
					if (roundTripMs)
						await new Promise((resolve) => setTimeout(resolve, roundTripMs));
					roundTrips++;
					batchDepth++;
					try {
						return await value.apply(target, args);
					} finally {
						batchDepth--;
					}
				};
			}
			if (prop === "prepare" && typeof value === "function") {
				return (sql: string) => {
					statements.push(sql);
					const prepared = (value as (s: string) => object).call(target, sql);
					const delayed = new Proxy(prepared, {
						get(statement, method) {
							const execute = Reflect.get(statement, method);
							if (method === "bind") {
								return (...args: unknown[]) => {
									execute.apply(statement, args);
									return delayed;
								};
							}
							if (typeof execute !== "function") return execute;
							return async (...args: unknown[]) => {
								if (batchDepth === 0) roundTrips++;
								if (roundTripMs && batchDepth === 0)
									await new Promise((resolve) =>
										setTimeout(resolve, roundTripMs),
									);
								return execute.apply(statement, args);
							};
						},
					});
					return delayed;
				};
			}
			return value;
		},
	});
	return {
		client: createDbClient(counted as never),
		sqlite,
		statements: () => statements,
		roundTrips: () => roundTrips,
	};
}

describe("getAppsBySlugsWithTools", () => {
	it("retains schema lengths without returning schema, template, review or CSP payloads", async () => {
		const { client, sqlite, statements } = db();
		try {
			const large = JSON.stringify({
				type: "object",
				description: "x".repeat(100_000),
			});
			sqlite
				.prepare(
					"UPDATE app_tools SET input_schema = ?, output_schema = ?, output_template = ?, review_diff = ?",
				)
				.run(large, large, large, large);
			const [surface] = await getAppsBySlugsWithTools(client, [
				{ slug: "beta", projection: "contract" },
			]);
			expect(surface?.tools.length).toBeGreaterThan(0);
			expect(JSON.stringify(surface)).not.toContain("x".repeat(100));
			expect(
				surface?.tools.every(
					(tool) =>
						tool.outputSchema === null &&
						tool.outputTemplate === null &&
						tool.reviewDiff === null,
				),
			).toBe(true);
			expect(statements().join("\n")).not.toContain("app_tool_csp_domains");
			expect(
				surface?.tools.every((tool) => tool.inputSchemaChars === large.length),
			).toBe(true);
		} finally {
			sqlite.close();
		}
	});

	it("omits per-row schema size math and skips the tool load for metadata-only requests", async () => {
		const { client, sqlite, statements } = db();
		try {
			const large = JSON.stringify({
				type: "object",
				description: "x".repeat(100_000),
			});
			sqlite.prepare("UPDATE app_tools SET input_schema = ?").run(large);
			const [noChars, appOnly, withChars] = await getAppsBySlugsWithTools(
				client,
				[
					{ slug: "beta", projection: "contract", schemaChars: false },
					{ slug: "alpha", projection: "contract", includeTools: false },
					{ slug: "beta", projection: "contract" },
				],
			);
			// Same rows in the same order; only the size expression is gone.
			expect(noChars?.tools.map((tool) => tool.toolId)).toEqual(
				withChars?.tools.map((tool) => tool.toolId),
			);
			expect(
				noChars?.tools.every(
					(tool) =>
						tool.inputSchemaChars === undefined &&
						(tool.inputSchema as { type?: string }).type === "object",
				),
			).toBe(true);
			expect(
				withChars?.tools.every(
					(tool) => tool.inputSchemaChars === large.length,
				),
			).toBe(true);
			expect(appOnly?.app.slug).toBe("alpha");
			expect(appOnly?.tools).toEqual([]);
			const toolReads = statements().filter((sql) => sql.includes("app_tools"));
			expect(toolReads).toHaveLength(2);
			expect(
				toolReads.filter((sql) => sql.includes("input_schema_chars")),
			).toHaveLength(1);
		} finally {
			sqlite.close();
		}
	});

	it("keeps metadata and definition projections separate within a shared batch", async () => {
		const { client, sqlite } = db();
		try {
			sqlite.exec(
				`UPDATE app_tools SET input_schema = '{"type":"object","properties":{"recordId":{"type":"string"}}}'`,
			);
			const [index, definition] = await getAppsBySlugsWithTools(client, [
				{ slug: "beta", projection: "contract" },
				{ slug: "beta" },
			]);
			expect(index?.tools[0]?.inputSchema).toEqual({ type: "object" });
			expect(definition?.tools[0]?.inputSchema).toHaveProperty(
				"properties.recordId",
			);
		} finally {
			sqlite.close();
		}
	});

	it("hydrates twenty distinct selections with catalog data within one second of D1 round trips", async () => {
		vi.useFakeTimers();
		const { client, sqlite } = db(20, 250);
		sqlite.exec(
			"INSERT INTO app_catalog (id) VALUES ('catalog-beta'); UPDATE apps SET catalog_app_id = 'catalog-beta' WHERE slug = 'beta'",
		);
		try {
			const requests = Array.from({ length: 20 }, (_, i) => ({
				slug: "beta",
				toolIds: [`extra_${i}`],
			}));
			const started = Date.now();
			const pending = getAppsBySlugsWithTools(client, requests);
			await vi.runAllTimersAsync();
			const results = await pending;
			expect(results.map((r) => r?.tools.map((t) => t.toolId))).toEqual(
				requests.map((r) => r.toolIds),
			);
			expect(results.every((r) => r?.catalogMcp?.id === "catalog-beta")).toBe(
				true,
			);
			expect(Date.now() - started).toBeLessThan(1000);
		} finally {
			sqlite.close();
			vi.useRealTimers();
		}
	});

	it.each(["single", "batch", "owned-id"] as const)(
		"keeps %s hydration of 1,900 tools below a one-second D1 round-trip budget",
		async (mode) => {
			vi.useFakeTimers();
			const { client, sqlite, statements } = db(1898, 250);
			sqlite.exec("UPDATE apps SET organization_id = 'org-alpha'");
			try {
				const started = Date.now();
				const pending =
					mode === "single"
						? getAppBySlugWithTools(client, "beta")
						: mode === "owned-id"
							? getAppByIdWithToolsForOrganization(
									client,
									"app-beta",
									"org-alpha",
								)
							: getAppsBySlugsWithTools(client, [{ slug: "beta" }]).then(
									([result]) => result,
								);
				await vi.runAllTimersAsync();
				expect((await pending)?.tools).toHaveLength(1900);
				// Model network latency, not local SQLite speed. The old 38 sequential
				// CSP reads alone consumed 9.5s even when the table was empty.
				expect(Date.now() - started).toBeLessThan(1000);
				expect(statements()).toHaveLength(3);
			} finally {
				sqlite.close();
				vi.useRealTimers();
			}
		},
	);

	it("attaches CSP only to selected tools of the resolved app", async () => {
		const { client, sqlite } = db();
		sqlite.exec(`INSERT INTO app_tool_csp_domains (id, app_tool_id, domain_type, domain_url, active) VALUES
			('csp-first', 't-beta-1', 'connect', 'https://first.example', 1),
			('csp-second', 't-beta-2', 'resource', 'https://second.example', 0),
			('csp-disabled', 't-beta-off', 'connect', 'https://disabled.example', 1),
			('csp-foreign', 't-alpha-1', 'connect', 'https://foreign.example', 1)`);
		for (const surface of [
			await getAppBySlugWithTools(client, "beta", { toolIds: ["second"] }),
			...(await getAppsBySlugsWithTools(client, [
				{ slug: "beta", toolIds: ["second"] },
			])),
		]) {
			expect(surface?.tools).toHaveLength(1);
			expect(surface?.tools[0]?.toolCspDomains).toEqual([
				{
					toolId: "second",
					domainType: "resource",
					domainUrl: "https://second.example",
					active: false,
				},
			]);
		}
		sqlite.close();
	});

	it("answers every requested slug in request order, distinguishing empty from missing", async () => {
		const { client } = db();
		const results = await getAppsBySlugsWithTools(client, [
			{ slug: "alpha" },
			{ slug: "nope" },
			{ slug: "gamma" },
		]);

		expect(results).toHaveLength(3);
		// Asked for and found, with one tool.
		expect(results[0]?.app.slug).toBe("alpha");
		expect(results[0]?.tools).toHaveLength(1);
		// Asked for and does not exist — null, never a silent gap.
		expect(results[1]).toBeNull();
		// Exists but has NO tools: an empty array, clearly not the same as null.
		expect(results[2]?.app.slug).toBe("gamma");
		expect(results[2]?.tools).toEqual([]);
	});

	it("reads many apps without one statement per app", async () => {
		const { client, statements } = db();
		await getAppsBySlugsWithTools(client, [
			{ slug: "alpha" },
			{ slug: "beta" },
			{ slug: "gamma" },
		]);
		// The whole point: a fixed handful of statements regardless of app count.
		// One apps read + one app_tools read + one csp read (no catalog ids here).
		const selects = statements().filter((sql) =>
			sql.toLowerCase().startsWith("select"),
		);
		// Guard against a vacuous pass: the proxy must actually be observing SQL.
		expect(selects.length).toBeGreaterThan(0);
		expect(selects.length).toBeLessThanOrEqual(3);
		// And every app must be covered by a single `in (...)` read, not by N reads.
		expect(
			selects.filter((sql) => sql.includes('from "app_tools"')),
		).toHaveLength(1);
	});

	it("preserves per-app tool ordering (sort_order, created_at)", async () => {
		const { client } = db();
		const [beta] = await getAppsBySlugsWithTools(client, [{ slug: "beta" }]);
		// Inserted 2-then-1; sort_order must win, and disabled tools are excluded.
		expect(beta?.tools.map((tool) => tool.toolId)).toEqual(["first", "second"]);
	});

	it("applies each entry's tool selection independently", async () => {
		const { client } = db();
		const results = await getAppsBySlugsWithTools(client, [
			{ slug: "beta", toolIds: ["second"] },
			{ slug: "beta" },
			{ slug: "beta", endpointPrefixes: ["skills"] },
		]);
		// Same slug three times, three different selections — no cross-talk.
		expect(results[0]?.tools.map((t) => t.toolId)).toEqual(["second"]);
		expect(results[1]?.tools.map((t) => t.toolId)).toEqual(["first", "second"]);
		expect(results[2]?.tools.map((t) => t.toolId)).toEqual(["first"]);
	});

	it("never exceeds D1's bound-parameter cap, even at the contract maximum", async () => {
		const { client, statements } = db();
		const slugs = Array.from({ length: 50 }, (_, i) => ({
			slug: `missing-${i}`,
			toolIds: ["a", "b", "c"],
		}));
		await getAppsBySlugsWithTools(client, slugs);
		expect(statements().length).toBeGreaterThan(0);
		for (const sql of statements()) {
			expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(100);
		}
	});

	it("chunks oversized tool selections in both single-app and batched reads", async () => {
		const toolIds = Array.from({ length: 105 }, (_, index) => `extra_${index}`);
		const { client, statements } = db(toolIds.length);

		const single = await getAppBySlugWithTools(client, "beta", { toolIds });
		const [batched] = await getAppsBySlugsWithTools(client, [
			{ slug: "beta", toolIds },
		]);

		expect(single?.tools.map((tool) => tool.toolId)).toEqual(toolIds);
		expect(batched?.tools.map((tool) => tool.toolId)).toEqual(toolIds);
		for (const sql of statements()) {
			expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(100);
		}
	});

	it("hydrates apps across organizations with connection filtering in three round trips", async () => {
		const { client, sqlite, roundTrips } = db();
		const insertOrg = sqlite.prepare(
			"INSERT INTO organizations (id, name, slug, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		// org-one denies every `crm` connection tool; org-two sets no limit.
		insertOrg.run(
			"org-one",
			"One",
			"one",
			JSON.stringify({ connectionResourceLimits: { crm: [] } }),
			"2026-07-31",
			"2026-07-31",
		);
		insertOrg.run("org-two", "Two", "two", null, "2026-07-31", "2026-07-31");
		const insertInstance = sqlite.prepare(
			"INSERT INTO connection_instances (id, provider_id, owner_user_id, organization_id, label, token_ids, created_at, updated_at) VALUES (?, 'crm', 'user', ?, ?, '[]', '2026-07-31', '2026-07-31')",
		);
		insertInstance.run("inst-one", "org-one", "One");
		insertInstance.run("inst-two", "org-two", "Two");
		sqlite.exec(
			"INSERT INTO app_catalog (id) VALUES ('catalog-two'); INSERT INTO app_catalog_mcp_prompts (id, catalog_app_id, prompt_name) VALUES ('prompt-two', 'catalog-two', 'summarize')",
		);
		const insertApp = sqlite.prepare(
			"INSERT INTO apps (id, organization_id, slug, name, catalog_app_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		const insertTool = sqlite.prepare(
			"INSERT INTO app_tools (id, app_id, tool_id, enabled, sort_order, config, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, '2026-07-31', '2026-07-31')",
		);
		const connection = (instance?: string, scope?: string) =>
			JSON.stringify({
				auth: {
					type: "connection",
					connectionId: "crm",
					...(instance ? { connectionInstanceId: instance } : {}),
					...(scope ? { credentialScope: scope } : {}),
				},
			});
		const slugs: string[] = [];
		for (const org of ["one", "two"]) {
			for (const suffix of ["a", "b"]) {
				const slug = `${org}-${suffix}`;
				slugs.push(slug);
				insertApp.run(
					`app-${slug}`,
					`org-${org}`,
					slug,
					slug,
					slug === "two-b" ? "catalog-two" : null,
					"2026-07-31",
					"2026-07-31",
				);
				insertTool.run(`${slug}-plain`, `app-${slug}`, "plain", 1, "{}");
				insertTool.run(
					`${slug}-user`,
					`app-${slug}`,
					"user_scoped",
					2,
					connection(`inst-${org}`, "user"),
				);
				insertTool.run(
					`${slug}-own`,
					`app-${slug}`,
					"own_instance",
					3,
					connection(`inst-${org}`),
				);
				// Another tenant's instance id must never satisfy this app.
				insertTool.run(
					`${slug}-foreign`,
					`app-${slug}`,
					"foreign_instance",
					4,
					connection(org === "one" ? "inst-two" : "inst-one"),
				);
				insertTool.run(
					`${slug}-missing`,
					`app-${slug}`,
					"missing_instance",
					5,
					connection("inst-absent"),
				);
			}
		}
		sqlite.exec(
			"INSERT INTO app_tool_csp_domains (id, app_tool_id, domain_type, domain_url, active) VALUES ('csp-two-a', 'two-a-own', 'connect', 'https://two.example', 1)",
		);
		try {
			const before = roundTrips();
			const batched = await getAppsBySlugsWithTools(
				client,
				slugs.map((slug) => ({ slug })),
			);
			// Apps, then tools + CSP + catalog, then every organization's
			// connection limits and instances: constant in apps and organizations.
			expect(roundTrips() - before).toBe(3);
			expect(
				batched.map((surface) => surface?.tools.map((tool) => tool.toolId)),
			).toEqual([
				["plain", "user_scoped"],
				["plain", "user_scoped"],
				["plain", "user_scoped", "own_instance"],
				["plain", "user_scoped", "own_instance"],
			]);
			expect(
				batched[2]?.tools.find((tool) => tool.toolId === "own_instance")
					?.toolCspDomains,
			).toEqual([
				{
					toolId: "own_instance",
					domainType: "connect",
					domainUrl: "https://two.example",
					active: true,
				},
			]);
			expect(batched[3]?.catalogMcp?.id).toBe("catalog-two");
			expect(batched[3]?.catalogPrompts.map((p) => p.id)).toEqual([
				"prompt-two",
			]);
			for (const [index, slug] of slugs.entries()) {
				const start = roundTrips();
				expect(await getAppBySlugWithTools(client, slug)).toEqual(
					batched[index],
				);
				expect(roundTrips() - start).toBe(3);
			}
		} finally {
			sqlite.close();
		}
	});

	it("returns [] for an empty request without touching the database", async () => {
		const { client, statements } = db();
		expect(await getAppsBySlugsWithTools(client, [])).toEqual([]);
		expect(statements()).toEqual([]);
	});
});

/**
 * Aggregate entries that carry a stable `appId` resolve by id, so renaming an
 * app's slug cannot break the link — but an id must never reach an app the
 * aggregate ownership rule refuses: the host's own organization or an explicit
 * installation/provider grant.
 */
describe("getAppsBySlugsWithTools with id-linked entries", () => {
	const PROXY_ID = "3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";
	const BASE_ID = "7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d";
	const FOREIGN_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

	function ownershipDb() {
		const fixture = db();
		const insertOrg = fixture.sqlite.prepare(
			"INSERT INTO organizations (id, name, slug, descope_tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		insertOrg.run("org-acme", "Acme", "acme", null, "2026-07-31", "2026-07-31");
		insertOrg.run(
			"org-sample",
			"Sample",
			"sample",
			null,
			"2026-07-31",
			"2026-07-31",
		);
		insertOrg.run(
			"org-platform",
			"Platform",
			"tedix",
			null,
			"2026-07-31",
			"2026-07-31",
		);
		const insertApp = fixture.sqlite.prepare(
			"INSERT INTO apps (id, organization_id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		// The acme proxy, already renamed away from the slug its links stored.
		insertApp.run(
			PROXY_ID,
			"org-acme",
			"crm-acme-renamed",
			"CRM",
			"2026-07-31",
			"2026-07-31",
		);
		insertApp.run(
			BASE_ID,
			"org-platform",
			"crm",
			"CRM",
			"2026-07-31",
			"2026-07-31",
		);
		insertApp.run(
			FOREIGN_ID,
			"org-sample",
			"sample-private",
			"Private",
			"2026-07-31",
			"2026-07-31",
		);
		const insertTool = fixture.sqlite.prepare(
			"INSERT INTO app_tools (id, app_id, tool_id, enabled, sort_order, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		insertTool.run(
			"t-base-1",
			BASE_ID,
			"list_contacts",
			1,
			1,
			"{}",
			"2026-07-31",
			"2026-07-31",
		);
		insertTool.run(
			"t-foreign-1",
			FOREIGN_ID,
			"private_list",
			1,
			1,
			"{}",
			"2026-07-31",
			"2026-07-31",
		);
		fixture.sqlite
			.prepare(
				"INSERT INTO policy_packs (id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('trust', 'Trust', 'installation-trust', 'system', 'shared', 'active', 1, '2026-01-01T00:00:00.000Z', 'operator', ?)",
			)
			.run(
				JSON.stringify({
					installationTrust: {
						version: 1,
						aggregate: {
							sharedSourceOrganizationIds: ["org-platform"],
							aggregateHostOrganizationIds: ["org-platform"],
						},
					},
				}),
			);
		return fixture;
	}

	it("resolves by id after the target's slug changed", async () => {
		const { client } = ownershipDb();
		const [proxy, base] = await getAppsBySlugsWithTools(client, [
			// Stored slug is stale; the id still names the app.
			{ slug: "crm-acme", appId: PROXY_ID, hostOrganizationId: "org-acme" },
			{ slug: "crm-old", appId: BASE_ID, hostOrganizationId: "org-acme" },
		]);
		expect(proxy?.app.id).toBe(PROXY_ID);
		expect(proxy?.app.slug).toBe("crm-acme-renamed");
		// A platform base app is shared with every organization.
		expect(base?.app.id).toBe(BASE_ID);
		expect(base?.tools.map((tool) => tool.toolId)).toEqual(["list_contacts"]);
	});

	it("still resolves entries without an id by slug", async () => {
		const { client } = ownershipDb();
		const [legacy, linked] = await getAppsBySlugsWithTools(client, [
			{ slug: "crm" },
			{ slug: "crm-acme", appId: PROXY_ID, hostOrganizationId: "org-acme" },
		]);
		expect(legacy?.app.id).toBe(BASE_ID);
		expect(linked?.app.id).toBe(PROXY_ID);
	});

	it("applies the same authority to legacy slug links with a host", async () => {
		const { client, sqlite } = ownershipDb();
		const requests = [
			{ slug: "sample-private", hostOrganizationId: "org-acme" },
			{ slug: "sample-private", hostOrganizationId: "org-sample" },
			{ slug: "crm", hostOrganizationId: "org-acme" },
		];
		let surfaces = await getAppsBySlugsWithTools(client, requests);
		expect(surfaces.map((row) => row?.app.id ?? null)).toEqual([
			null,
			FOREIGN_ID,
			BASE_ID,
		]);
		sqlite.exec("DELETE FROM policy_packs");
		surfaces = await getAppsBySlugsWithTools(client, requests);
		expect(surfaces.map((row) => row?.app.id ?? null)).toEqual([
			null,
			FOREIGN_ID,
			null,
		]);
		sqlite
			.prepare(
				"INSERT INTO provider_installations (id,provider_organization_id,customer_organization_id,status) VALUES ('provider-grant','org-sample','org-acme','active')",
			)
			.run();
		expect(
			(await getAppsBySlugsWithTools(client, [requests[0]!]))[0]?.app.id,
		).toBe(FOREIGN_ID);
	});

	it("refuses an id naming another organization's app, without falling back to the slug", async () => {
		const { client } = ownershipDb();
		const results = await getAppsBySlugsWithTools(client, [
			// The stored slug names a resolvable app; the id must still be refused.
			{ slug: "crm", appId: FOREIGN_ID, hostOrganizationId: "org-acme" },
			// No host organization: nothing to check ownership against.
			{ slug: "crm", appId: BASE_ID },
			// The owning organization itself may link its own app.
			{ slug: "x", appId: FOREIGN_ID, hostOrganizationId: "org-sample" },
		]);
		expect(results[0]).toBeNull();
		expect(results[1]).toBeNull();
		expect(results[2]?.app.id).toBe(FOREIGN_ID);
	});

	it("lets a customer organization link a provider's app only under an active provider installation", async () => {
		const fixture = ownershipDb();
		const insert = fixture.sqlite.prepare(
			"INSERT INTO provider_installations (id, provider_organization_id, provider_app_id, provider_api_key_id, external_tenant_id, customer_organization_id, allowed_origin, host_tenant_argument, host_tenant_namespace, status, paused_at, provisioned_by, created_at, updated_at) VALUES (?, 'org-sample', ?, 'key', 'ext', 'org-acme', 'https://acme.test', 'tenant', 'sample', ?, ?, 'test', '2026-07-31', '2026-07-31')",
		);
		const link = {
			slug: "x",
			appId: FOREIGN_ID,
			hostOrganizationId: "org-acme",
		};
		insert.run("pi-paused", FOREIGN_ID, "paused", "2026-07-31");
		expect(
			(await getAppsBySlugsWithTools(fixture.client, [link]))[0],
		).toBeNull();
		insert.run("pi-active", FOREIGN_ID, "active", null);
		const [granted] = await getAppsBySlugsWithTools(fixture.client, [link]);
		expect(granted?.app.id).toBe(FOREIGN_ID);
	});

	it("lets a platform-organization host link any organization's app by id", async () => {
		const { client } = ownershipDb();
		const [foreign] = await getAppsBySlugsWithTools(client, [
			{ slug: "x", appId: FOREIGN_ID, hostOrganizationId: "org-platform" },
		]);
		expect(foreign?.app.id).toBe(FOREIGN_ID);
	});

	it("refuses unconfigured names even when an organization matches an old platform name", async () => {
		const { client, sqlite } = ownershipDb();
		sqlite.exec("DELETE FROM policy_packs");
		expect(
			await getAppsBySlugsWithTools(client, [
				{ slug: "crm", appId: BASE_ID, hostOrganizationId: "org-acme" },
				{
					slug: "sample-private",
					appId: FOREIGN_ID,
					hostOrganizationId: "org-platform",
				},
			]),
		).toEqual([null, null]);
	});

	it("batches source authority without trusting names or exceeding D1 limits", async () => {
		const { client, sqlite, statements } = ownershipDb();
		const sources = [
			"org-acme",
			"org-platform",
			...Array.from({ length: 110 }, (_, i) => `org-unrelated-${i}`),
		];
		expect(
			await getAggregateAllowedSourceOrganizationIds(
				client,
				"org-acme",
				sources,
			),
		).toEqual(new Set(["org-acme", "org-platform"]));
		for (const sql of statements())
			expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(100);
		sqlite.exec("DELETE FROM policy_packs");
		expect(
			await getAggregateAllowedSourceOrganizationIds(
				client,
				"org-acme",
				sources,
			),
		).toEqual(new Set(["org-acme"]));
	});

	it("keeps id reads within D1's bound-parameter cap", async () => {
		const { client, statements } = ownershipDb();
		const requests = Array.from({ length: 50 }, (_, index) => ({
			slug: `missing-${index}`,
			appId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
			hostOrganizationId: `org-host-${index}`,
		}));
		await getAppsBySlugsWithTools(client, [
			...requests,
			{ slug: "x", appId: FOREIGN_ID, hostOrganizationId: "org-acme" },
		]);
		for (const sql of statements()) {
			expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(100);
		}
	});
});
