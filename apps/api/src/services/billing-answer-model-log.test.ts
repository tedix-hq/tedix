import { hashAnalyticsLabel } from "@tedix/api-contract/schemas/facet-turn-analytics";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { countModelCalls } from "./billing-answer-model-log";
import type { ProductionReportRunInput } from "./production-reports-types";

const chats = [
	{ key: "a", conversationId: "tedi_a:main", figuresSince: "2026-12-20" },
	{ key: "b", conversationId: "tedi_a:receipt", figuresSince: null },
];
vi.mock("@tedix/db/queries/billing-figure-withholding", () => ({
	nextBillingConversation: async (_db: unknown, after: string) => {
		const chat = chats.find(({ key }) => key > after);
		return chat ? { ...chat, tediId: "tedi_a" } : null;
	},
}));
afterEach(() => vi.unstubAllGlobals());

it("counts each chat's model calls since its billing read, without a gap", async () => {
	const windows: string[][] = [];
	vi.stubGlobal("fetch", async (url: string) => {
		const filters = JSON.parse(new URL(url).searchParams.get("filters")!) as {
			value: string[];
		}[];
		const [from, to, ...labels] = filters.map(({ value }) => value[0]!);
		expect(labels).toEqual([hashAnalyticsLabel("main"), "tedi_a"]);
		windows.push([from!, to!]);
		return Response.json({ result_info: { total_count: 2 } });
	});
	const page = await countModelCalls({
		context: {
			db: {},
			env: { CF_AI_GATEWAY_TOKEN: "t", AI_GATEWAY_LLM_ID: "g" },
		},
		now: new Date("2026-12-27T00:00:00.000Z"),
		deadline: Date.now() + 60_000,
	} as unknown as ProductionReportRunInput);
	expect(windows).toEqual([
		["2026-12-19T23:59:59.999Z", "2026-12-23T00:00:00.000Z"],
		["2026-12-22T23:59:59.999Z", "2026-12-26T00:00:00.000Z"],
		["2026-12-25T23:59:59.999Z", "2026-12-27T00:00:00.000Z"],
	]);
	expect(page).toEqual({
		rows: [{ store: "model calls", blocksRead: 1, rows: 6 }],
		complete: true,
		nextCursor: null,
	});
});
