import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import type { MemoryFact } from "@tedix/db/schema/memory-graph";
const mocks = vi.hoisted(() => ({
	lexical: vi.fn(),
	graph: vi.fn(),
	temporal: vi.fn(),
	hydrate: vi.fn(),
	fallback: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/hybrid-recall", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/memory-graph/hybrid-recall")
	>()),
	lexicalRecall: mocks.lexical,
	graphRecall: mocks.graph,
	temporalRecall: mocks.temporal,
	hydrateRecall: mocks.hydrate,
	fallbackRecall: mocks.fallback,
}));
import { recallContextMemoryFacts } from "./memory-context-recall";
const db = {} as DbClient;
const fact = (id: string) =>
	({
		id,
		organizationId: "fictional-a",
		content: `knowledge ${id}`,
		confidence: 0.8,
		replacesFactIds: [],
	}) as unknown as MemoryFact;
const scope = {
	organizationId: "fictional-a",
	tediId: "tedi-a",
	query: "cobalt yesterday",
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.lexical.mockResolvedValue([{ factId: "a", score: 3 }]);
	mocks.graph.mockResolvedValue([]);
	mocks.temporal.mockResolvedValue([]);
	mocks.hydrate.mockResolvedValue([fact("a"), fact("b")]);
	mocks.fallback.mockResolvedValue([fact("a")]);
});
afterEach(() => vi.useRealTimers());
describe("hybrid memory orchestration", () => {
	it("coalesces normalized context searches and rechecks eligibility", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-11-21T12:00:00Z"),
		});
		const params = { ...scope, query: "cached cobalt" };
		const results = await Promise.all([
			recallContextMemoryFacts(db, params),
			recallContextMemoryFacts(db, { ...params, query: "  CACHED   cobalt  " }),
		]);
		expect(results.map((rows) => rows.map((row) => row.factId))).toEqual([
			["a"],
			["a"],
		]);
		expect(mocks.lexical).toHaveBeenCalledTimes(1);
		// A fact restricted or removed since search must not enter the prompt.
		mocks.hydrate.mockResolvedValue([]);
		expect(await recallContextMemoryFacts(db, params)).toEqual([]);
		expect(mocks.lexical).toHaveBeenCalledTimes(1);
	});
	it("isolates context recall by organization, private owner and eligibility filters", async () => {
		const params = { ...scope, query: "isolated cobalt" };
		for (const change of [
			{},
			{ organizationId: "fictional-b" },
			{ tediId: "tedi-b" },
			{ domainIds: ["domain-b"] },
			{ factTypes: ["business"] },
			{ minConfidence: 0.9 },
			{ includeGraphAnchors: true },
		])
			await recallContextMemoryFacts(db, { ...params, ...change });
		expect(mocks.lexical).toHaveBeenCalledTimes(7);
	});
	it("keeps canonical lexical and graph candidates without managed recall", async () => {
		mocks.lexical.mockResolvedValue([{ factId: "a", score: 3 }]);
		mocks.graph.mockResolvedValue([{ factId: "b", score: 0.8 }]);
		mocks.hydrate.mockResolvedValue([fact("a"), fact("b")]);
		const rows = await recallContextMemoryFacts(db, scope);
		expect(rows.map((row) => row.factId)).toEqual(["a", "b"]);
		expect(mocks.lexical).toHaveBeenCalled();
		expect(mocks.graph).toHaveBeenCalled();
	});
});
