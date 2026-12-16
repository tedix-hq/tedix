import { DatabaseSync } from "node:sqlite";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, vi } from "vite-plus/test";
import { dispatchTediMemoryReflection } from "./tedi-memory-reflection";

vi.mock("@tedix/db/queries/memory-graph/hybrid-recall", () => ({
	backfillFactSearch: vi.fn().mockResolvedValue(1),
}));

it("dispatches nightly reflection for every active organization across pages", async () => {
	using sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(organizations));
	const insert = sqlite.prepare(
		"INSERT INTO organizations(id, name, slug, metadata) VALUES (?, ?, ?, ?)",
	);
	const activeIds = Array.from({ length: 51 }, (_, index) => `org-${index}`);
	for (const id of activeIds) insert.run(id, id, id, "{}");
	insert.run(
		"org-retired",
		"Retired",
		"retired",
		JSON.stringify({ retiredAt: "2026-10-25T00:00:00Z" }),
	);

	const create = vi.fn(async (options: { id: string }) => ({ id: options.id }));
	const env = {
		DB: createD1Facade(sqlite),
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		MEMORY_REFLECTION_WORKFLOW: { create },
	} as unknown as CloudflareEnv;
	const runId = "nightly-run";

	const counts = await dispatchTediMemoryReflection(
		env,
		Date.parse("2026-10-26T04:10:00Z"),
		runId,
	);

	expect(counts).toEqual({
		searchRowsBackfilled: activeIds.length,
		organizationsDispatched: activeIds.length,
		workflowsDispatched: activeIds.length,
	});
	expect(create.mock.calls.map(([options]) => options)).toEqual(
		expect.arrayContaining(
			activeIds.map((id) => ({
				id: `reflection-${id}-${runId}`,
				params: { organizationId: id, scope: "full" },
			})),
		),
	);
	expect(create).toHaveBeenCalledTimes(activeIds.length);
});
