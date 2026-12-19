import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { coreTable } from "../core-store/client";
import { policyPacks } from "../schema/control-plane";
import { organizations } from "../schema/organizations";
import { createMigratedPostgres } from "../test/test-postgres";
import { getPublishedModelCatalog } from "./model-catalog";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const config = modelCatalogConfig([
		modelCatalogEntry("azure-openai/example-custom"),
	]);
	const publish = async (
		version: number,
		status = "active",
		definition: unknown = { modelCatalog: config },
	) => {
		await db.insert(coreTable(db, policyPacks)).values({
			id: `catalog-${version}`,
			name: "Example catalog",
			slug: "model-catalog",
			scope: "system",
			target: "shared",
			status: status as "active",
			version,
			publishedAt: "2026-01-01T00:00:00Z",
			publishedBy: "example-admin",
			definition: definition as never,
		});
	};
	return { engine, db, config, publish };
}
describe("published model registry", () => {
	it("requires bootstrap and loads the published system snapshot", async () => {
		const f = await fixture();
		await expect(getPublishedModelCatalog(f.db)).rejects.toThrow();
		await f.publish(1);
		expect(await getPublishedModelCatalog(f.db)).toEqual(f.config);
	});
	it.each(["archived", "draft"])(
		"does not restore older authority behind a %s newest head",
		async (status) => {
			const f = await fixture();
			await f.publish(1);
			await f.publish(2, status);
			await expect(getPublishedModelCatalog(f.db)).rejects.toThrow();
		},
	);
	it("rejects malformed newest configuration instead of using an older valid version", async () => {
		const f = await fixture();
		await f.publish(1);
		await f.publish(2, "active", { modelCatalog: { version: 1, entries: [] } });
		await expect(getPublishedModelCatalog(f.db)).rejects.toThrow();
	});
	it("rejects tenant-owned or unpublished rows", async () => {
		const f = await fixture();
		await f.publish(1);
		await f.db
			.insert(coreTable(f.db, organizations))
			.values({ id: "example-org", name: "Example", slug: "example" });
		await f.engine.exec(
			"UPDATE policy_packs SET organization_id='example-org'",
		);
		await expect(getPublishedModelCatalog(f.db)).rejects.toThrow();
		await f.engine.exec(
			"UPDATE policy_packs SET organization_id=NULL,published_by=NULL",
		);
		await expect(getPublishedModelCatalog(f.db)).rejects.toThrow();
	});
});
