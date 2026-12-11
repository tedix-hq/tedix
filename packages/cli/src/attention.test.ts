import { describe, expect, spyOn, test } from "bun:test";
import { runAttentionCommand } from "./attention";
import type { NativeToolContext } from "./work";
function fixture(
	options: {
		endpoint?: string;
		callable?: string;
		organization?: string;
		result?: unknown;
	} = {},
) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const endpoint = options.endpoint ?? "attention/listDeckCards";
	const freshness = {
		source: "orpc",
		sourceRef: endpoint,
		sourceHash: "fixture-hash",
		syncedAt: "2026-10-19T12:00:00.000Z",
	};
	const descriptor = (name: string, endpoint: string) => ({
		name,
		endpoint,
		toolRowId: `row-${name}`,
		eligible: true,
		authorized: true,
		schemaFreshness: freshness,
	});
	const native = descriptor("tedix__configured_deck_list", endpoint);
	const callable = options.callable ?? "attention.list_deck_cards";
	const client = {
		getTimeoutMs: () => 10000,
		callToolWithDestructiveApproval: async () => {
			throw new Error("Unexpected approval");
		},
		callTool: async (name: string, input: Record<string, unknown>) => {
			calls.push({ name, input });
			if (name === "get_info")
				return {
					nativeContext: {
						version: 1,
						surface: "mcp-gateway",
						appId: "app",
						appSlug: "tedix",
						organizationId: options.organization ?? "fictional-orchard",
						actor: { authType: "apiKey" },
						nativeTransportAvailable: true,
					},
					nativeCatalog: {
						status: "usable",
						search: descriptor("configured_search", "catalog/search"),
						describe: descriptor("configured_describe", "catalog/describe"),
					},
				};
			if (name === "configured_search")
				return {
					results: [
						{
							callable,
							authorized: true,
							native,
							outputSchema: { type: "object" },
						},
					],
				};
			if (name === "configured_describe")
				return {
					callable,
					authorized: true,
					native,
					schemaFreshness: freshness,
					parameters: { type: "object" },
				};
			if (name === native.name)
				return (
					options.result ?? {
						cards: [],
						count: 0,
						complete: true,
						observedAt: "2026-10-19T12:00:00.000Z",
					}
				);
			throw new Error(`Unexpected tool ${name}`);
		},
	} as NativeToolContext["client"];
	return {
		ctx: {
			client,
			json: true,
			positionals: ["list"],
			workspace: "fixture",
			mcpUrl: "https://mcp.tedix.test/mcp",
			organizationId: "fictional-orchard",
		},
		calls,
	};
}
describe("Deck CLI native transport", () => {
	test("lists OS decisions in text and JSON", async () => {
		const result = {
			data: [
				{
					id: "decision-1",
					source: "interaction",
					requestId: "request-1",
					subject: "Publish the weekly report",
					decision: "approved",
					decidedAt: "2026-10-19T12:00:00.000Z",
					workItemId: null,
					receipt: {
						ownerId: "owner-1",
						actorType: "tedi",
						actorId: "tedi-1",
						actorName: "Orchard assistant",
						reason: "The report passed its checks.",
					},
				},
			],
			nextBefore: "older-decisions-cursor",
		};
		const { ctx, calls } = fixture({
			endpoint: "workInteractions/listDecidedForYou",
			callable: "work.list_decided_for_you",
			result,
		});
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(
				await runAttentionCommand("deck", {
					...ctx,
					positionals: ["decided"],
					json: false,
				}),
			).toBe(0);
			expect(output).toHaveBeenLastCalledWith(
				"Publish the weekly report\n  approved · Orchard assistant · 2026-10-19T12:00:00.000Z",
			);
			expect(
				await runAttentionCommand("deck", {
					...ctx,
					positionals: ["decided"],
					limit: 1,
				}),
			).toBe(0);
			expect(JSON.parse(output.mock.lastCall![0])).toEqual(result);
			expect(
				calls
					.filter(({ name }) => name === "tedix__configured_deck_list")
					.map(({ input }) => input),
			).toEqual([{ limit: 25 }, { limit: 1 }]);
		} finally {
			output.mockRestore();
		}
	});

	test("refuses a different organization before catalog lookup", async () => {
		const { ctx, calls } = fixture({ organization: "other-orchard" });
		expect(await runAttentionCommand("deck", ctx)).toBe(2);
		expect(calls.map((call) => call.name)).toEqual(["get_info"]);
	});
	test("does not mutate when the supplied card and payload IDs differ", async () => {
		const { ctx, calls } = fixture();
		ctx.positionals = [
			"decide",
			"wrong",
			JSON.stringify({
				kind: "interaction",
				decision: {
					requestId: "11111111-1111-4111-8111-111111111111",
					expectedRequestVersion: 3,
					responseKind: "answer",
					body: "Proceed",
					metadata: {},
				},
			}),
		];
		expect(await runAttentionCommand("deck", ctx)).toBe(2);
		expect(calls).toEqual([]);
	});
});
