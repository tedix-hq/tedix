import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	AGGREGATE_APPS_PATH,
	applyAppReferenceWrites,
	CONNECTION_PROVIDER_ID_PATH,
	listAppSlugCandidates,
	listAppToolsByConnectionProvider,
	listAppsLinkingToApp,
	listAppsReferencingConnectionProvider,
	listCatalogAppsByScanConnection,
} from "./app-reference-maintenance";

const ACME = "org-acme";
const SAMPLE = "org-sample";
const BASE = "00000000-0000-4000-8000-0000000000b1";
const PROXY = "00000000-0000-4000-8000-0000000000b2";
const GATEWAY = "00000000-0000-4000-8000-0000000000b3";
const OTHER = "00000000-0000-4000-8000-0000000000b4";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('${ACME}', 'Acme', 'acme'), ('${SAMPLE}', 'Sample', 'sample');
	`);
	return fixture;
}

async function insertApp(
	engine: PostgresTestEngine,
	id: string,
	organizationId: string,
	slug: string,
	metadata: unknown,
) {
	await engine.query(
		"INSERT INTO apps (id, organization_id, name, slug, metadata) VALUES ($1, $2, $3, $3, $4::jsonb)",
		[
			id,
			organizationId,
			slug,
			metadata === undefined ? null : JSON.stringify(metadata),
		],
	);
}

async function metadataOf(engine: PostgresTestEngine, id: string) {
	const {
		rows: [row],
	} = await engine.query<{ metadata: unknown }>(
		"SELECT metadata FROM apps WHERE id = $1",
		[id],
	);
	return row!.metadata;
}

describe("app reference maintenance queries", () => {
	it("resolves slugs globally and exactly, like the gateway", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, BASE, SAMPLE, "mailer", undefined);
		await insertApp(engine, OTHER, ACME, "mailer", undefined);
		await insertApp(engine, PROXY, ACME, "acme-mailer", undefined);
		const slugs = Array.from({ length: 120 }, (_, i) => `missing-${i}`);
		const candidates = await listAppSlugCandidates(db, [
			...slugs,
			"mailer",
			"acme-mailer",
			"MAILER",
		]);
		expect(candidates.get("mailer")?.map((c) => c.id)).toEqual([BASE, OTHER]);
		expect(candidates.get("acme-mailer")?.map((c) => c.organizationId)).toEqual(
			[ACME],
		);
		expect(candidates.has("MAILER")).toBe(false);
	});

	it("finds cross-org linkers by appId or slug", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, BASE, SAMPLE, "mailer", undefined);
		await insertApp(engine, PROXY, ACME, "acme-mailer", {
			mcpConfig: { aggregateApps: [{ slug: "mailer" }] },
		});
		await insertApp(engine, GATEWAY, ACME, "acme-unified", {
			mcpConfig: { aggregateApps: [{ slug: "old-name", appId: BASE }] },
		});
		await insertApp(engine, OTHER, SAMPLE, "unrelated", {
			mcpConfig: { aggregateApps: [{ slug: "something" }] },
		});
		const linkers = await listAppsLinkingToApp(db, {
			appId: BASE,
			slug: "mailer",
		});
		expect(linkers.map((row) => row.id)).toEqual([PROXY, GATEWAY]);
	});

	it("finds every connection-provider reference", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, BASE, SAMPLE, "mailer", {
			mcpConfig: { openApiSync: { connectionProviderId: "mailer-2" } },
		});
		await insertApp(engine, PROXY, ACME, "acme-mailer", {
			mcpConfig: { connectionProviderId: "mailer-2" },
		});
		await insertApp(engine, GATEWAY, ACME, "acme-unified", {
			mcpConfig: {
				aggregateApps: [
					{ slug: "acme-mailer", connectionProviderId: "mailer-2" },
				],
			},
		});
		await insertApp(engine, OTHER, SAMPLE, "other", {
			mcpConfig: { connectionProviderId: "mailer-3" },
		});
		await engine.exec(`
			INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at, scan_connection_id, scan_organization_id)
				VALUES ('cat-1', 'Mailer', 'mcp', 'now', 'mailer-2', '${ACME}'),
				       ('cat-2', 'Other', 'mcp', 'now', 'mailer-3', NULL);
			INSERT INTO app_tools (id, app_id, tool_type_id, tool_id, title, input_schema, config)
				VALUES ('tool-1', '${PROXY}', 'rpc', 'send_email', 'Send', '{}', '{"auth":{"type":"connection","connectionId":"mailer-2"}}'),
				       ('tool-2', '${BASE}', 'rpc', 'list_email', 'List', '{}', '{"auth":{"type":"connection","connectionId":"mailer-3"}}');
		`);
		expect(
			(await listAppsReferencingConnectionProvider(db, "mailer-2")).map(
				(row) => row.id,
			),
		).toEqual([BASE, PROXY, GATEWAY]);
		expect(
			(
				await listAppsReferencingConnectionProvider(db, "mailer-2", {
					organizationId: ACME,
				})
			).map((row) => row.id),
		).toEqual([PROXY, GATEWAY]);
		expect(
			(await listCatalogAppsByScanConnection(db, "mailer-2")).map((r) => r.id),
		).toEqual(["cat-1"]);
		expect(
			await listCatalogAppsByScanConnection(db, "mailer-2", {
				organizationId: SAMPLE,
			}),
		).toEqual([]);
		expect(await listAppToolsByConnectionProvider(db, "mailer-2")).toEqual([
			{
				id: "tool-1",
				appId: PROXY,
				organizationId: ACME,
				toolId: "send_email",
				connectionId: "mailer-2",
			},
		]);
	});

	it("applies compare-and-set writes and leaves other metadata intact", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, PROXY, ACME, "acme-mailer", {
			branding: { color: "blue" },
			mcpConfig: {
				connectionProviderId: "mailer-2",
				aggregateApps: [{ slug: "mailer" }],
			},
		});
		const [scan] = await listAppsLinkingToApp(db, {
			appId: BASE,
			slug: "mailer",
		});
		expect(scan?.aggregateAppsJson).toBeTypeOf("string");
		await applyAppReferenceWrites(db, [
			{
				kind: "app_metadata",
				appId: PROXY,
				path: AGGREGATE_APPS_PATH,
				before: scan!.aggregateAppsJson,
				after: JSON.stringify([{ slug: "mailer", appId: BASE }]),
				afterIsJson: true,
			},
			{
				kind: "app_metadata",
				appId: PROXY,
				path: CONNECTION_PROVIDER_ID_PATH,
				before: "mailer-2",
				after: "mailer-3",
				afterIsJson: false,
			},
			{
				kind: "app_slug",
				appId: PROXY,
				before: "acme-mailer",
				after: "acme-mail",
			},
		]);
		expect(await metadataOf(engine, PROXY)).toEqual({
			branding: { color: "blue" },
			mcpConfig: {
				connectionProviderId: "mailer-3",
				aggregateApps: [{ slug: "mailer", appId: BASE }],
			},
		});
		expect(
			(await engine.query("SELECT slug FROM apps WHERE id = $1", [PROXY]))
				.rows[0],
		).toEqual({ slug: "acme-mail" });
	});

	it("rolls back the whole batch when any row no longer matches its plan", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, PROXY, ACME, "acme-mailer", {
			mcpConfig: { connectionProviderId: "mailer-2" },
		});
		await insertApp(engine, GATEWAY, ACME, "acme-unified", {
			mcpConfig: { connectionProviderId: "mailer-9" },
		});
		const before = await metadataOf(engine, PROXY);
		await expect(
			applyAppReferenceWrites(db, [
				{
					kind: "app_metadata",
					appId: PROXY,
					path: CONNECTION_PROVIDER_ID_PATH,
					before: "mailer-2",
					after: "mailer-3",
					afterIsJson: false,
				},
				{
					kind: "app_metadata",
					appId: GATEWAY,
					path: CONNECTION_PROVIDER_ID_PATH,
					before: "mailer-2",
					after: "mailer-3",
					afterIsJson: false,
				},
			]),
		).rejects.toMatchObject({
			code: "22P02",
			detail: expect.stringContaining("stale_reference_plan"),
		});
		expect(await metadataOf(engine, PROXY)).toEqual(before);
	});

	it("refuses a slug rename onto a slug claimed after planning", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, PROXY, ACME, "acme-mailer", undefined);
		await insertApp(engine, OTHER, SAMPLE, "acme-mail", undefined);
		await expect(
			applyAppReferenceWrites(db, [
				{
					kind: "app_slug",
					appId: PROXY,
					before: "acme-mailer",
					after: "acme-mail",
				},
			]),
		).rejects.toMatchObject({
			code: "22P02",
			detail: expect.stringContaining("stale_reference_plan"),
		});
		expect(
			(await engine.query("SELECT slug FROM apps WHERE id = $1", [PROXY]))
				.rows[0],
		).toEqual({ slug: "acme-mailer" });
	});

	it("rewrites catalog scan connections and tool connection ids", async () => {
		const { db, engine } = await fixture();
		await insertApp(engine, PROXY, ACME, "acme-mailer", undefined);
		await engine.exec(`
			INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at, scan_connection_id)
				VALUES ('cat-1', 'Mailer', 'mcp', 'now', 'mailer-2');
			INSERT INTO app_tools (id, app_id, tool_type_id, tool_id, title, input_schema, config)
				VALUES ('tool-1', '${PROXY}', 'rpc', 'send_email', 'Send', '{}', '{"auth":{"type":"connection","connectionId":"mailer-2"},"x":1}');
		`);
		await applyAppReferenceWrites(db, [
			{
				kind: "catalog_scan_connection",
				catalogAppId: "cat-1",
				before: "mailer-2",
				after: "mailer-3",
			},
			{
				kind: "app_tool_connection",
				toolRowId: "tool-1",
				before: "mailer-2",
				after: "mailer-3",
			},
		]);
		expect(
			(
				await engine.query(
					"SELECT scan_connection_id FROM catalog.app_catalog WHERE id = 'cat-1'",
				)
			).rows[0],
		).toEqual({ scan_connection_id: "mailer-3" });
		const {
			rows: [tool],
		} = await engine.query<{ config: unknown }>(
			"SELECT config FROM app_tools WHERE id = 'tool-1'",
		);
		expect(tool?.config).toEqual({
			auth: { type: "connection", connectionId: "mailer-3" },
			x: 1,
		});
	});
});
