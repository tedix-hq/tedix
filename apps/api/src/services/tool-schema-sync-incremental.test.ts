/**
 * Incremental projection planning against migrated PostgreSQL.
 *
 * The post-deploy sync plans only endpoints whose stored contract hash differs
 * from the deployed contract. These tests pin the round trip the deploy relies
 * on: a projection stores the hash, the next plan skips the endpoint, and any
 * code-derived change or non-projection write brings it back.
 */

import { apps } from "@tedix/db/schema-pg/tables/access";
import { upsertTool } from "@tedix/db/queries/tools/app-tools";
import { describe, expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { planIncrementalToolSchemaSyncProjection } from "./tool-schema-sync-plan";
import { runToolSchemaSync } from "./tool-schema-sync";

const APP_ID = "5eed0020-0000-4000-8000-000000000020";
const ROUTER = "toolSchemaSync";

async function setup() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-fixture', 'Example', 'example')",
	);
	await db.insert(apps).values({
		id: APP_ID,
		organizationId: "org-fixture",
		name: "Tedix",
		slug: "tedix",
	} as never);
	return { engine, db };
}

type Db = Awaited<ReturnType<typeof setup>>["db"];

function plan(db: Db, options: Record<string, unknown> = {}) {
	return planIncrementalToolSchemaSyncProjection(
		db,
		{ mode: "projection", router: ROUTER, ...options },
		APP_ID,
	);
}

/** One workflow batch, exactly as ToolSchemaSyncWorkflow hands it over. */
async function runBatch(
	db: Db,
	frozen: Awaited<ReturnType<typeof plan>>,
	options: Record<string, unknown> = {},
) {
	return runToolSchemaSync(db, {
		mode: "projection",
		source: "rpc",
		target: "both",
		apply: true,
		router: ROUTER,
		...options,
		appId: APP_ID,
		endpoints: frozen.endpoints,
		toolIdOverrides: frozen.toolIds,
	});
}

describe("incremental tool schema projection", () => {
	it("plans every endpoint once, then nothing after the projection stored its hashes", async () => {
		const { db, engine } = await setup();

		const first = await plan(db);
		expect(first.endpoints.length).toBeGreaterThan(0);
		expect(first.unchanged).toBe(0);
		expect(Object.keys(first.toolIds)).toEqual(first.endpoints);

		const result = await runBatch(db, first);
		expect(result.created).toBe(first.endpoints.length);
		expect(result.failed).toBe(0);

		const { rows: hashes } = await engine.query<{
			contract_hash: string | null;
		}>("SELECT contract_hash FROM app_tools");
		expect(hashes).toHaveLength(first.endpoints.length);
		expect(
			hashes.every((row) => /^[0-9a-f]{64}$/.test(row.contract_hash ?? "")),
		).toBe(true);

		const second = await plan(db);
		expect(second.endpoints).toEqual([]);
		expect(second.toolIds).toEqual({});
		expect(second.unchanged).toBe(first.endpoints.length);
	});

	it("re-plans a row that a non-projection write changed", async () => {
		const { db } = await setup();
		const first = await plan(db);
		await runBatch(db, first);
		const target = first.endpoints[0] as string;
		const row = await db.query.appTools.findFirst({
			where: { toolId: first.toolIds[target] as string },
		});
		if (!row) throw new Error("projected row missing");
		const { id, createdAt, updatedAt, contractHash, ...rest } = row;
		expect(contractHash).not.toBeNull();
		await upsertTool(db, { ...rest, id, description: "hand edited" } as never);

		const replanned = await plan(db);
		expect(replanned.endpoints).toEqual([target]);
		const repaired = await runBatch(db, replanned);
		expect(repaired.updated).toBe(1);
		expect((await plan(db)).endpoints).toEqual([]);
	});

	it("re-plans an endpoint whose code-derived projection changed", async () => {
		const { db } = await setup();
		const first = await plan(db);
		await runBatch(db, first);
		const target = first.endpoints[0] as string;
		const kindOverrides = { [target]: "destructive" as const };

		const changed = await plan(db, { kindOverrides });
		expect(changed.endpoints).toEqual([target]);
		expect(changed.toolIds).toEqual({ [target]: first.toolIds[target] });
		const result = await runBatch(db, changed, { kindOverrides });
		expect(result.updated).toBe(1);
		expect((await plan(db, { kindOverrides })).endpoints).toEqual([]);
	});
});
