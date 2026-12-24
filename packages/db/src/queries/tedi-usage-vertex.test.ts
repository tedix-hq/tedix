import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import {
	buildVertexCallCostRow,
	getProviderSpendWindowTotals,
	insertCallCosts,
} from "./tedi-usage";

it("keeps calls without an organization out of org-scoped sessions", () => {
	const row = buildVertexCallCostRow({
		orgId: null,
		tediId: "tedi-1",
		source: "vertex-direct:test",
		model: "image",
	});
	expect(row.sessionType).toBe("unattributed");
});

it("counts failed and unpriced calls against the Vertex request cap without adding spend", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one')",
	);

	const since = "2026-11-27T00:00:00.000Z";
	const input = {
		orgId: "org-1",
		source: "vertex-direct:test",
		model: "image",
		snapshotAt: since,
	};
	const priced = { costUsd: 2, rateVersionId: "rate" };
	const successful = buildVertexCallCostRow({
		...input,
		tokens: { inputTokens: 5, outputTokens: 5 },
		priced,
	});
	const failed = buildVertexCallCostRow({ ...input, priced, success: false });
	// Direct Vertex usage must not be eligible for customer billing settlement.
	expect(successful.executionId ?? null).toBeNull();
	expect(failed.estimatedCostUsd).toBeNull();
	await insertCallCosts(db, [
		successful,
		failed,
		buildVertexCallCostRow(input),
		buildVertexCallCostRow({
			...input,
			priced,
			snapshotAt: "2026-11-26T23:59:59.999Z",
		}),
		{
			...buildVertexCallCostRow({ ...input, priced }),
			provider: "azure-openai",
		},
	]);

	expect(
		await getProviderSpendWindowTotals(db, {
			provider: "google-vertex",
			since,
		}),
	).toEqual({
		callCount: 3,
		totalTokens: 10,
		knownCostUsd: 2,
		quarantinedCalls: 2,
	});
});
