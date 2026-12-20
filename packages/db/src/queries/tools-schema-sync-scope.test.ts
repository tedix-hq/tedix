import { apps } from "../schema/apps";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { appTools } from "../schema/tools";
import {
	getToolById,
	listToolTypesByAppAndIds,
	listToolsForScopePreviewByAppIds,
	upsertTool,
} from "./tools/app-tools";
import {
	listToolContractHashesForSchemaSync,
	listToolIdsForSchemaSync,
	listToolsForSchemaSync,
	listToolsForSchemaSyncScoped,
	recordToolContractHashes,
	refreshToolSchemaProvenance,
} from "./tools/schema-sync";

const APP_ID = "5eed0020-0000-4000-8000-000000000020";
const OTHER_APP_ID = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-08-18T00:00:00.000Z";
const LATER = "2026-08-19T00:00:00.000Z";

async function setup(
	rows: Array<{
		id: string;
		toolId: string;
		endpoint?: string | null;
		appId?: string;
		authRequired?: boolean;
	}>,
) {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db
		.insert(coreTable(db, organizations))
		.values(["org"].map((id) => ({ id, name: id, slug: id })));
	await db.insert(coreTable(db, apps)).values(
		[APP_ID, OTHER_APP_ID].map((id) => ({
			id,
			organizationId: "org",
			slug: id,
			name: id,
		})),
	);
	for (const row of rows) {
		await db.insert(coreTable(db, appTools)).values({
			id: row.id,
			appId: row.appId ?? APP_ID,
			toolId: row.toolId,
			title: row.toolId,
			toolTypeId: "rpc",
			authRequired: row.authRequired,
			config:
				row.endpoint === null
					? {}
					: {
							transport: "rpc",
							endpoint: row.endpoint ?? `router/${row.toolId}`,
						},
			createdAt: NOW,
			updatedAt: NOW,
		});
	}
	return db;
}

describe("listToolsForSchemaSyncScoped", () => {
	it("matches either lookup key within the requested app", async () => {
		const db = await setup([
			{ id: "a", toolId: "list_alpha", endpoint: "alpha/list" },
			{ id: "b", toolId: "list_bravo", endpoint: "bravo/list" },
			{ id: "c", toolId: "renamed_charlie", endpoint: "charlie/list" },
			{ id: "d", toolId: "list_delta", endpoint: "delta/list" },
			{
				id: "x",
				toolId: "list_alpha",
				endpoint: "alpha/list",
				appId: OTHER_APP_ID,
			},
		]);

		const scoped = await listToolsForSchemaSyncScoped(db, APP_ID, {
			endpoints: ["alpha/list", "charlie/list"],
			toolIds: ["list_alpha", "list_delta"],
		});

		expect(scoped.map((row) => row.id)).toEqual(["a", "d", "c"]);
	});

	it("returns nothing for an empty scope instead of the whole app", async () => {
		const db = await setup([{ id: "a", toolId: "list_alpha" }]);
		expect(
			await listToolsForSchemaSyncScoped(db, APP_ID, {
				endpoints: [],
				toolIds: [],
			}),
		).toEqual([]);
	});

	it("accepts more than 100 keys per lookup without dropping or duplicating rows", async () => {
		const rows = Array.from({ length: 137 }, (_, index) => ({
			id: `id-${index}`,
			toolId: `tool_${String(index).padStart(3, "0")}`,
			endpoint: `router/proc${index}`,
		}));
		const db = await setup(rows);

		const scoped = await listToolsForSchemaSyncScoped(db, APP_ID, {
			endpoints: rows.map((row) => row.endpoint),
			toolIds: rows.map((row) => row.toolId),
		});

		expect(scoped.map((row) => row.id)).toEqual(rows.map((row) => row.id));
	});
});

describe("listToolIdsForSchemaSync", () => {
	it("enumerates the app's tool ids in the stable sync order", async () => {
		const db = await setup([
			{ id: "b", toolId: "list_bravo" },
			{ id: "a", toolId: "list_alpha" },
			{ id: "x", toolId: "list_zulu", appId: OTHER_APP_ID },
		]);
		expect(await listToolIdsForSchemaSync(db, APP_ID)).toEqual([
			"list_alpha",
			"list_bravo",
		]);
	});
});

describe("listToolTypesByAppAndIds", () => {
	it("excludes both unknown IDs and IDs belonging to another app", async () => {
		const db = await setup([
			{ id: "owned", toolId: "list_owned" },
			{ id: "unrequested", toolId: "list_unrequested" },
			{ id: "outside", toolId: "list_outside", appId: OTHER_APP_ID },
		]);

		expect(
			await listToolTypesByAppAndIds(db, APP_ID, [
				"owned",
				"outside",
				"unknown",
			]),
		).toEqual([{ id: "owned", toolTypeId: "rpc" }]);
	});
});

describe("listToolsForScopePreviewByAppIds", () => {
	it("returns only the bounded authorization projection", async () => {
		const db = await setup([
			{ id: "scope-tool", toolId: "list_alpha", authRequired: true },
		]);

		const [tool] = await listToolsForScopePreviewByAppIds(db, [APP_ID]);

		expect(tool).toMatchObject({
			id: "scope-tool",
			authRequired: true,
		});
		expect(tool).not.toHaveProperty("inputSchema");
		expect(tool).not.toHaveProperty("outputSchema");
		expect(tool).not.toHaveProperty("meta");
	});
});

describe("refreshToolSchemaProvenance", () => {
	it("touches more than 100 rows and re-certifies drift without moving updated_at", async () => {
		const touched = Array.from({ length: 120 }, (_, index) => ({
			id: `touch-${index}`,
			toolId: `touch_${index}`,
		}));
		const db = await setup([
			...touched,
			{ id: "drift", toolId: "drifted" },
			{ id: "untouched", toolId: "untouched" },
		]);
		await refreshToolSchemaProvenance(db, {
			touchIds: touched.map((row) => row.id),
			certify: [
				{
					id: "drift",
					schemaSourceRef: "router/drifted",
					schemaSourceHash: "a".repeat(64),
				},
			],
			now: LATER,
		});

		const rows = await listToolsForSchemaSync(db, APP_ID);
		const byId = new Map(rows.map((row) => [row.id, row]));
		for (const row of touched) {
			expect(byId.get(row.id)).toMatchObject({
				schemaSyncedAt: LATER,
				updatedAt: NOW,
				schemaSourceHash: null,
			});
		}
		expect(byId.get("drift")).toMatchObject({
			schemaDialect: "json-schema-2020-12",
			schemaSource: "orpc",
			schemaSourceRef: "router/drifted",
			schemaSourceHash: "a".repeat(64),
			schemaSyncedAt: LATER,
			updatedAt: NOW,
		});
		expect(byId.get("untouched")).toMatchObject({
			schemaSyncedAt: null,
			updatedAt: NOW,
		});
	});

	it("is a no-op with nothing to refresh", async () => {
		const db = await setup([{ id: "a", toolId: "list_alpha" }]);
		await refreshToolSchemaProvenance(db, {
			touchIds: [],
			certify: [],
			now: LATER,
		});
		expect((await getToolById(db, "a"))?.schemaSyncedAt).toBeNull();
	});
});

describe("tool contract hashes", () => {
	it("records hashes without moving updated_at and clears them on ordinary edits", async () => {
		const config = { transport: "rpc", endpoint: "alpha/list" } as const;
		const db = await setup([
			{ id: "a", toolId: "list_alpha", endpoint: config.endpoint },
			{ id: "b", toolId: "custom_tool", endpoint: null },
			{
				id: "x",
				toolId: "list_alpha",
				endpoint: config.endpoint,
				appId: OTHER_APP_ID,
			},
		]);
		const contractHash = "c".repeat(64);
		await recordToolContractHashes(db, [{ id: "a", contractHash }]);

		expect(await listToolContractHashesForSchemaSync(db, APP_ID)).toEqual([
			{
				toolId: "custom_tool",
				transport: null,
				endpoint: null,
				contractHash: null,
			},
			{
				toolId: "list_alpha",
				transport: "rpc",
				endpoint: "alpha/list",
				contractHash,
			},
		]);
		expect((await getToolById(db, "a"))?.updatedAt).toBe(NOW);

		const edited = await upsertTool(db, {
			appId: APP_ID,
			toolId: "list_alpha",
			title: "list_alpha",
			toolTypeId: "rpc",
			config,
			writeCapability: "read",
			description: "edited",
		});

		expect(edited.contractHash).toBeNull();
	});
});
