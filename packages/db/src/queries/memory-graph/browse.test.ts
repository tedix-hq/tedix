import { memoryFacts, memoryEdges } from "../../schema-pg/core";
import { createMigratedPostgres } from "../../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { browseMemory } from "./browse";

async function setup() {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('orchard', 'Orchard', 'orchard'), ('other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('self', 'orchard', 'Self', 'self'), ('peer', 'orchard', 'Peer', 'peer');
	`);
	const insert = (
		id: string,
		patch: Partial<typeof memoryFacts.$inferInsert> = {},
	) =>
		pg.insert(memoryFacts).values({
			id,
			organizationId: "orchard",
			content: `Full text ${id}`,
			factType: "technical",
			confidence: 0.8,
			visibility: "org",
			createdAt: "2020-01-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
			...patch,
		});
	const read = (patch: Partial<Parameters<typeof browseMemory>[1]> = {}) =>
		browseMemory(db, {
			organizationId: "orchard",
			view: "stale",
			orderBy: "updated",
			limit: 20,
			offset: 0,
			...patch,
		});
	return { pg, insert, read };
}

describe("memory browser reads", () => {
	it("uses last accessed or creation age, excludes archived and private/foreign facts", async () => {
		const { insert, read } = await setup();
		await insert("old");
		await insert("recently-used", { lastAccessedAt: new Date().toISOString() });
		await insert("recently-created", { createdAt: new Date().toISOString() });
		await insert("archived", { archivedAt: "2026-01-01" });
		await insert("foreign", { organizationId: "other" });
		await insert("private", { tediId: "peer", visibility: "private" });
		await insert("own-private", { tediId: "self", visibility: "private" });
		expect((await read()).facts.map((f) => f.id)).toEqual(["old"]);
		expect((await read({ tediId: "self" })).facts.map((f) => f.id)).toEqual([
			"old",
			"own-private",
		]);
	});

	it("lists each source once for contradiction edges and hides private targets", async () => {
		const { pg, insert, read } = await setup();
		for (const id of ["source", "target-a", "target-b", "hidden-source"])
			await insert(id);
		await insert("private-target", { visibility: "private", tediId: "peer" });
		await pg.insert(memoryEdges).values([
			{
				id: "edge-a",
				sourceFactId: "source",
				targetFactId: "target-a",
				relationType: "contradicts",
			},
			{
				id: "edge-b",
				sourceFactId: "source",
				targetFactId: "target-b",
				relationType: "contradicts",
			},
			{
				id: "edge-private",
				sourceFactId: "hidden-source",
				targetFactId: "private-target",
				relationType: "contradicts",
			},
		]);
		expect(
			(await read({ view: "contradictions" })).facts.map((f) => f.id),
		).toEqual(["source"]);
	});

	it("shows current accessible facts, including ones without consolidation metadata", async () => {
		const { insert, read } = await setup();
		const content = "Long observation evidence ".repeat(150);
		await insert("current", {
			content,
			source: "consolidation://observation",
			metadata: { consolidation: { isHistory: false } },
		});
		await insert("history", {
			source: "consolidation://observation",
			metadata: { consolidation: { isHistory: true } },
		});
		await insert("learned");
		await insert("expired", { validTo: "2026-01-01" });
		await insert("private", { visibility: "private", tediId: "peer" });
		await insert("gap", { factType: "gap" });
		const facts = (await read({ view: "observations" })).facts;
		expect(facts.map((f) => f.id)).toEqual(["current", "learned"]);
		expect(facts[0]?.content).toBe(content);
		expect((await read({ view: "gaps" })).facts.map((f) => f.id)).toEqual([
			"gap",
		]);
		expect(
			(
				await read({ view: "observations", factId: "learned", limit: 1 })
			).facts.map((f) => f.id),
		).toEqual(["learned"]);
		expect(
			(await read({ view: "observations", factId: "private" })).facts,
		).toEqual([]);
		expect(
			(await read({ view: "observations", factId: "expired" })).facts,
		).toEqual([]);
	});

	it("filters proof facts and their summaries before paginating", async () => {
		const { insert, read } = await setup();
		const key = "fictional:orchard-memory-proof-20261018";
		await insert("a-proof", { topicKey: key });
		await insert("b-proof-summary", {
			metadata: { consolidation: { entityKey: key, isHistory: false } },
		});
		await insert("c-proof-hours", { topicKey: `${key}:hours` });
		await insert("d-proof-notebooks", { topicKey: `${key}:notebooks` });
		await insert("e-proof-summary-hours", {
			metadata: {
				consolidation: { entityKey: `${key}:hours`, isHistory: false },
			},
		});
		await insert("real", { topicKey: `${key}-notes` });
		for (const filters of [
			{ view: "observations" },
			{ view: "observations", search: "Full text" },
			{ view: "stale" },
		] as const) {
			const { facts, nextOffset } = await read({ ...filters, limit: 1 });
			expect(facts.map((f) => f.id)).toEqual(["real"]);
			expect(nextOffset).toBeNull();
		}
	});
});
