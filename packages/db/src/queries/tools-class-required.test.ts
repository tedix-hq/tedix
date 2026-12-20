import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { apps } from "../schema/apps";
import { appTools } from "../schema/tools";
import { propagateTools } from "./catalog/fork-propagation";
import { getToolsByAppId, upsertTool } from "./tools/app-tools";

const APP_ID = "5eed0020-0000-4000-8000-000000000020";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db
		.insert(coreTable(db, organizations))
		.values(["example-org"].map((id) => ({ id, name: id, slug: id })));
	await db.insert(coreTable(db, apps)).values({
		id: APP_ID,
		organizationId: "example-org",
		name: "Source",
		slug: "source",
		primaryDomain: "source.example",
	});
	return db;
}

const base = {
	appId: APP_ID,
	toolTypeId: "rpc",
	title: "Tidy notes",
	config: { transport: "rpc", endpoint: "notes/tidy" },
};

it("creates each new tool once when propagation repeats a target app ID", async () => {
	const db = await setup();
	const targetAppId = "5eed0021-0000-4000-8000-000000000021";
	await db.insert(coreTable(db, apps)).values({
		id: targetAppId,
		organizationId: "example-org",
		name: "Fork",
		slug: "fork",
		primaryDomain: "fork.example",
	});
	await db.insert(coreTable(db, appTools)).values({
		...base,
		id: "source-tool",
		toolId: "list_notes",
		writeCapability: "read",
	});

	const result = await propagateTools(db, {
		sourceAppId: APP_ID,
		appIds: [targetAppId, targetAppId],
		dryRun: false,
	});

	expect(result.results.map(({ action }) => action)).toEqual(["created"]);
	expect(await getToolsByAppId(db, targetAppId)).toMatchObject([
		{ toolId: "list_notes" },
	]);
});

describe("a new tool row states its class", () => {
	it("refuses copying a write without a tier into a fork", async () => {
		const db = await setup();
		await db.insert(coreTable(db, appTools)).values({
			...base,
			id: "source-tool",
			toolId: "tidy_notes",
			writeCapability: "write",
		});
		await expect(
			propagateTools(db, {
				sourceAppId: APP_ID,
				appIds: ["target-app"],
				dryRun: false,
			}),
		).rejects.toThrow("has no risk tier");
		expect(await db.select().from(coreTable(db, appTools))).toHaveLength(1);
	});

	it("refuses a new tool with no write class", async () => {
		await expect(
			upsertTool(await setup(), { ...base, toolId: "tidy_notes" }),
		).rejects.toThrow("Tool tidy_notes has no write class");
	});

	it("refuses a destructive tool stated as a bounded write", async () => {
		await expect(
			upsertTool(await setup(), {
				...base,
				toolId: "tidy_notes",
				writeCapability: "destructive",
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			}),
		).rejects.toThrow("declared destructive");
	});

	it("saves a write with an explicit tier and a read with none", async () => {
		const db = await setup();
		const write = await upsertTool(db, {
			...base,
			toolId: "tidy_notes",
			writeCapability: "write",
			meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		});
		expect(write.meta).toEqual({
			"com.tedix/policy": {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		});
		const read = await upsertTool(db, {
			...base,
			toolId: "list_notes",
			writeCapability: "read",
		});
		expect(read.writeCapability).toBe("read");
	});

	it("keeps an existing declaration on an unrelated update and refuses clearing it", async () => {
		const db = await setup();
		const original = await upsertTool(db, {
			...base,
			toolId: "tidy_notes",
			writeCapability: "write",
			meta: {
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
					declared: true,
				},
			},
		});
		const updated = await upsertTool(db, {
			...base,
			toolId: "tidy_notes",
			title: "Renamed",
		});
		expect(updated.meta).toEqual(original.meta);
		expect(updated.writeCapability).toBe("write");
		await expect(
			upsertTool(db, {
				...base,
				id: original.id,
				toolId: "tidy_notes",
				writeCapability: null,
			}),
		).rejects.toThrow("has no write class");
		await expect(
			upsertTool(db, { ...base, toolId: "tidy_notes", meta: null }),
		).rejects.toThrow("has no risk tier");
	});

	it("refuses a new or resubmitted write without a tier", async () => {
		const db = await setup();
		await expect(
			upsertTool(db, {
				...base,
				toolId: "tidy_notes",
				writeCapability: "write",
			}),
		).rejects.toThrow("has no risk tier");
		await db
			.insert(coreTable(db, appTools))
			.values({ ...base, id: "legacy", toolId: "legacy_tool" } as never);
		await expect(
			upsertTool(db, { ...base, toolId: "legacy_tool", title: "Renamed" }),
		).rejects.toThrow("has no write class");
	});
});
