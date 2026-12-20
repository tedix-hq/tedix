import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { describeGovernanceConformance } from "@tedix/agent-governance/conformance";
import {
	createInMemoryAdapters,
	InMemoryMemoryAdapter,
} from "@tedix/agent-governance/in-memory";
import {
	exportMemory,
	importMemory,
} from "@tedix/agent-governance/memory-transfer";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import { hashValue } from "@tedix/agent-governance/hash";
import { memoryFacts, memoryEdges } from "../../schema-pg/core";
import { OrganizationMemoryAdapter, factReviewState } from "./memory-adapter";
import { getFactById } from "./facts";
import { searchFacts } from "./fact-search";
const scope = { organizationId: "org-test" };
const provenance = {
	actor: { id: "agent-1", kind: "agent" },
	source: { surface: "test" },
};
async function fixture(
	beforeQuery?: (query: string, engine: PostgresTestEngine) => void,
) {
	const { db, pg, engine, close } = await createMigratedPostgres((query) => {
		beforeQuery?.(query, engine);
	});
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-test', 'Example', 'example'), ('org-other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('owner', 'org-test', 'Owner', 'owner');
	`);
	return { db, pg, memory: new OrganizationMemoryAdapter(db, scope) };
}
describe("Organization fact memory", () => {
	let fixtures: Awaited<ReturnType<typeof fixture>>[];
	beforeEach(async () => {
		fixtures = [await fixture(), await fixture()];
	});
	describeGovernanceConformance("Organization fact memory conformance", () => ({
		...createInMemoryAdapters(),
		memory: fixtures.shift()!.memory,
	}));
});
describe("organization fact memory", () => {
	it("round-trips imported history with timestamps, reviews and rollback links", async () => {
		const source = new InMemoryMemoryAdapter(
			() => new Date("2024-03-01T00:00:00.000Z"),
		);
		const first = await source.write({
			key: "history",
			value: { fact: "original" },
			provenance,
			writtenAt: "2024-01-01T00:00:00.000Z",
			review: "approved",
			reviewedBy: "reviewer-1",
			reviewedAt: "2024-01-02T00:00:00.000Z",
			reviewNote: "Verified against source",
		});
		await source.write({
			key: "history",
			value: { fact: "rejected change" },
			provenance,
			writtenAt: "2024-02-01T00:00:00.000Z",
			review: "rejected",
			reviewedBy: "reviewer-2",
			reviewedAt: "2024-02-02T00:00:00.000Z",
			reviewNote: "",
		});
		await source.rollback("history", first.revisionId, provenance);
		const original = await exportMemory(source);
		const { memory } = await fixture();
		expect(await importMemory(memory, original, "source-store")).toBe(3);
		const parse = (bundle: string): MemoryRevision[] =>
			bundle
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
		const originals = parse(original);
		const imported = parse(await exportMemory(memory));
		const localIds = new Map(
			originals.map((row, i) => [row.revisionId, imported[i]!.revisionId]),
		);
		// Import allocates local IDs and records the source of each revision.
		expect(imported).toEqual(
			originals.map((row) => ({
				...row,
				revisionId: localIds.get(row.revisionId),
				provenance: {
					...row.provenance,
					importedFrom: [{ store: "source-store", revisionId: row.revisionId }],
				},
				...(row.rolledBackFrom !== undefined
					? { rolledBackFrom: localIds.get(row.rolledBackFrom) }
					: {}),
			})),
		);
	});
	it("maps fact review statuses without changing reader, search or edge results", async () => {
		const { db, pg, memory } = await fixture();
		const statuses = [
			"pending",
			"confirmed",
			"evidence_only",
			"restricted",
			"stale",
			"disputed",
			"rejected",
			"superseded",
			null,
		] as const;
		for (const [index, reviewStatus] of statuses.entries())
			await pg.insert(memoryFacts).values({
				id: `fact-${index}`,
				...scope,
				tediId: "owner",
				content: `Fact ${index}`,
				factType: "technical",
				confidence: 0.9 - index * 0.05,
				reviewStatus,
				source: "doc://guide",
				sourceSessionId: "session-1",
				metadata: { retained: true },
			});
		await pg.insert(memoryEdges).values({
			id: "edge",
			sourceFactId: "fact-0",
			targetFactId: "fact-1",
			relationType: "related_to",
		});
		const edgesBefore = await pg.select().from(memoryEdges);
		const before = await searchFacts(db, scope);
		const factBefore = await getFactById(db, scope, "fact-1");
		for (const [index, status] of statuses.entries()) {
			const entry = await memory.read(`fact-${index}`);
			expect(entry?.current).toMatchObject({
				key: `fact-${index}`,
				value: `Fact ${index}`,
				hash: await hashValue(`Fact ${index}`),
				review: factReviewState(status),
				provenance: {
					actor: { id: "memory-graph", kind: "system" },
					source: { surface: "doc://guide", traceId: "session-1" },
				},
			});
		}
		expect(statuses.map(factReviewState)).toEqual([
			"pending",
			"approved",
			"approved",
			"rejected",
			"rejected",
			"rejected",
			"rejected",
			"rejected",
			"pending",
		]);
		await memory.list();
		expect(await searchFacts(db, scope)).toEqual(before);
		expect(await getFactById(db, scope, "fact-1")).toEqual(factBefore);
		await memory.write({ key: "fact-1", value: "Changed fact", provenance });
		await memory.rollback(
			"fact-1",
			(await memory.history("fact-1"))[0]!.revisionId,
			provenance,
		);
		expect(
			(await searchFacts(db, scope)).map(
				({ metadata, updatedAt, ...row }) => row,
			),
		).toEqual(before.map(({ metadata, updatedAt, ...row }) => row));
		expect((await getFactById(db, scope, "fact-1"))?.metadata?.retained).toBe(
			true,
		);
		expect(await pg.select().from(memoryEdges)).toEqual(edgesBefore);
	});
	it("fences tenants and competing writes while preserving external fact edits", async () => {
		let compete = false;
		let winner: Promise<{ affectedRows: number }> | undefined;
		const { db, pg, memory } = await fixture((query, engine) => {
			if (compete && query.startsWith("update")) {
				compete = false;
				winner = engine.query(
					"UPDATE memory_facts SET content = $1 WHERE id = $2",
					["competing", "key"],
				);
			}
		});
		await memory.write({ key: "key", value: "first", provenance });
		const other = new OrganizationMemoryAdapter(db, {
			organizationId: "org-other",
		});
		expect(await other.read("key")).toBeNull();
		expect(await other.list()).toEqual([]);
		const revision = (await memory.history("key"))[0]!;
		await expect(
			other.review(revision.revisionId, "approve", provenance.actor),
		).rejects.toThrow("Unknown memory revision");
		await expect(
			other.write({ key: "key", value: "foreign", provenance }),
		).rejects.toThrow();
		expect(
			() =>
				new OrganizationMemoryAdapter(db, {
					...scope,
					workspaceId: "workspace",
				}),
		).toThrow("workspace store");
		// An existing writer's content edit is captured before the next adapter write.
		await pg.update(memoryFacts).set({ content: "external" });
		await memory.write({ key: "key", value: "third", provenance });
		expect((await memory.history("key")).map((r) => r.value)).toEqual([
			"first",
			"external",
			"third",
		]);
		compete = true;
		await expect(
			memory.write({ key: "key", value: "lost", provenance }),
		).rejects.toThrow("Memory fact changed concurrently");
		expect(await winner).toMatchObject({ affectedRows: 1 });
		expect((await memory.read("key"))?.current.value).toBe("competing");
		expect(await memory.history("key")).toHaveLength(4);
	});
});
