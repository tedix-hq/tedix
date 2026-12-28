import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
const mocks = vi.hoisted(() => ({
	lexical: vi.fn(),
	graph: vi.fn(),
	temporal: vi.fn(),
	hydrate: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/hybrid-recall", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/memory-graph/hybrid-recall")
	>()),
	graphRecall: mocks.graph,
	temporalRecall: mocks.temporal,
	hydrateRecall: mocks.hydrate,
}));
vi.mock("@tedix/db/queries/memory-graph/lexical-recall", () => ({
	lexicalRecall: mocks.lexical,
}));
import { recallContextMemoryFacts } from "./memory-context-recall";
import { recallMemoryFacts } from "./memory-hybrid-recall";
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
});
afterEach(() => vi.useRealTimers());
describe("hybrid memory orchestration", () => {
	it("shares lexical and graph results across normalized searches and rechecks eligibility", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-11-21T12:00:00Z"),
		});
		mocks.graph.mockResolvedValue([{ factId: "b", score: 0.8 }]);
		const params = { ...scope, query: "cached cobalt" };
		const results = await Promise.all([
			recallContextMemoryFacts(db, params),
			recallContextMemoryFacts(db, { ...params, query: "  CACHED   cobalt  " }),
		]);
		expect(results.map((rows) => rows.map((row) => row.factId))).toEqual([
			["a", "b"],
			["a", "b"],
		]);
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
});

it("shows rewordings as one result, judged only on what the asker may read", async () => {
	const rule =
		"For a red Ship, inspect the failed step and logs before retrying the deployment";
	const texts: Record<string, string> = {
		hidden: rule,
		first: rule,
		again:
			"Inspect logs and the failed step of a red Ship before any deployment retry",
		other:
			"Operational plans and private runbooks live in the private ops repository",
		report: `${rule}, record 11111111-1111-4111-8111-111111111111`,
		another: `${rule}, record 22222222-2222-4222-8222-222222222222`,
		short: "Deploys need approval",
		negated: "Deploys need review",
	};
	mocks.lexical.mockResolvedValue(
		Object.keys(texts).map((factId, index) => ({ factId, score: 9 - index })),
	);
	// Hydration drops "hidden", another tedi's private copy of the same rule.
	mocks.hydrate.mockResolvedValue(
		Object.entries(texts)
			.filter(([id]) => id !== "hidden")
			.map(([id, content]) => ({ ...fact(id), content })),
	);
	const ids = async (topK: number) =>
		(await recallMemoryFacts(db, { ...scope, topK })).map((row) => row.factId);
	expect(await ids(2)).toEqual(["first", "other"]);
	// Short texts and reports naming different records stay apart.
	mocks.hydrate.mockResolvedValue(
		["report", "another", "short", "negated"].map((id) => ({
			...fact(id),
			content: texts[id]!,
		})),
	);
	expect(await ids(10)).toEqual(["report", "another", "short", "negated"]);
});
