import { describe, expect, spyOn, test } from "bun:test";
import { runAttentionCommand } from "./attention";
import { parseOptions } from "./options";
import type { NativeToolContext } from "./work";

type ToolFixture = {
	endpoint: string;
	response: unknown;
	outputSchema?: Record<string, unknown>;
};

function fixture(
	options: {
		organization?: string;
		tools?: Record<string, ToolFixture>;
	} = {},
) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const tools = options.tools ?? {
		"os.list_deck_cards": {
			endpoint: "attention/listDeckCards",
			response: {
				cards: [],
				count: 0,
				complete: true,
				observedAt: "2026-10-19T12:00:00.000Z",
			},
		},
	};
	const freshness = {
		source: "orpc",
		sourceHash: "fixture-hash",
		syncedAt: "2026-10-19T12:00:00.000Z",
	};
	const descriptor = (name: string, endpoint: string) => ({
		name,
		endpoint,
		toolRowId: `row-${name}`,
		eligible: true,
		authorized: true,
		schemaFreshness: { ...freshness, sourceRef: endpoint },
	});
	const rows = Object.entries(tools).map(([callable, tool]) => ({
		callable,
		authorized: true,
		native: descriptor(`tedix__${callable.split(".")[1]}`, tool.endpoint),
		outputSchema: tool.outputSchema ?? { type: "object" },
	}));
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
					results: rows.filter(
						(row) => row.callable === `${input.namespace}.${input.query}`,
					),
				};
			if (name === "configured_describe") {
				const row = rows.find((row) => row.callable === input.callable)!;
				return {
					...row,
					schemaFreshness: row.native.schemaFreshness,
					parameters: { type: "object" },
				};
			}
			const row = rows.find((row) => row.native.name === name);
			if (row) return tools[row.callable]!.response;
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
			tools: {
				"work.list_decided_for_you": {
					endpoint: "workInteractions/listDecidedForYou",
					response: result,
				},
			},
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
					.filter(({ name }) => name === "tedix__list_decided_for_you")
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

	test("prints one readable line for invalid deck JSON arguments", async () => {
		const { ctx, calls } = fixture();
		const errors = spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const [positionals, expected] of [
				[["decide", "x", "{}"], "The decision JSON is invalid: "],
				[["decide", "x", "{bad"], "The decision JSON is not valid JSON"],
				[["list", "{bad"], "The selection JSON is not valid JSON"],
				[["list", '{"limit":0}'], "The selection JSON is invalid: limit: "],
			] as const) {
				errors.mockClear();
				expect(
					await runAttentionCommand("deck", {
						...ctx,
						positionals: [...positionals],
					}),
				).toBe(2);
				const [line] = errors.mock.lastCall!;
				expect(errors).toHaveBeenCalledTimes(1);
				expect(line).toStartWith(expected);
				expect(line).not.toContain("\n");
				expect(line).not.toContain("[");
			}
			expect(calls).toEqual([]);
		} finally {
			errors.mockRestore();
		}
	});

	test.each([
		[{ saved: false, message: "stale version" }, "stale version"],
		[{ saved: false, message: 1, error: "card closed" }, "card closed"],
		[{ saved: false, error: {} }, "The decision was not saved."],
		[false, "The decision was not saved."],
	] as const)(
		"prints the reason for an unsaved decision (%j)",
		async (response, message) => {
			const cardId = "11111111-1111-4111-8111-111111111111";
			const { ctx } = fixture({
				tools: {
					"os.decide_deck_card": {
						endpoint: "attention/decideDeckCard",
						response,
						outputSchema: {
							type: "object",
							properties: {
								saved: { const: true },
								cardId: { type: "string" },
							},
							required: ["saved", "cardId"],
						},
					},
				},
			});
			ctx.json = false;
			ctx.positionals = [
				"decide",
				cardId,
				JSON.stringify({
					kind: "interaction",
					decision: {
						requestId: cardId,
						expectedRequestVersion: 3,
						responseKind: "answer",
						body: "Proceed",
						metadata: {},
					},
				}),
			];
			const stderr = spyOn(console, "error").mockImplementation(() => {});
			try {
				expect(await runAttentionCommand("deck", ctx)).toBe(2);
				expect(stderr.mock.calls).toEqual([[message]]);
			} finally {
				stderr.mockRestore();
			}
		},
	);

	test("snoozes the interaction at its displayed version for two hours", async () => {
		const cardId = "11111111-1111-4111-8111-111111111111";
		const requestedAt = "2026-10-19T12:00:00.000Z";
		const request = {
			id: cardId,
			orgId: "22222222-2222-4222-8222-222222222222",
			workItemId: null,
			caseId: null,
			projectId: null,
			kind: "question",
			subject: "Review the draft",
			prompt: "Is the draft ready?",
			requestedFromType: "user",
			requestedFromId: "reviewer",
			creatorType: "user",
			creatorId: "author",
			creatorSessionId: null,
			state: "open",
			requestedAt,
			dueAt: null,
			expiresAt: null,
			resolvedAt: null,
			version: 3,
			metadata: {},
		};
		const { ctx, calls } = fixture({
			tools: {
				"os.get_deck_card": {
					endpoint: "attention/getDeckCard",
					response: {
						id: cardId,
						kind: "question",
						label: request.subject,
						project: "",
						urgency: "later",
						decision: null,
						source: "/deck",
						requestedAt,
						dueAt: null,
						score: 0,
						interaction: {
							request,
							effectiveState: "open",
							canRespond: true,
							canCancel: false,
							workItem: null,
							responseCount: 0,
						},
					},
				},
				"work.snooze_work_interactions": {
					endpoint: "workInteractions/snooze",
					response: request,
				},
			},
		});
		const { command, options } = parseOptions([
			"deck",
			"snooze",
			cardId,
			"--until",
			"2h",
		]);
		expect(command).toBe("deck");
		const before = Date.now();
		expect(
			await runAttentionCommand("deck", {
				...ctx,
				positionals: options.positionals ?? [],
				until: options.deckUntil,
			}),
		).toBe(0);
		const [read, write] = calls.filter((call) =>
			call.name.startsWith("tedix__"),
		);
		expect(read).toEqual({ name: "tedix__get_deck_card", input: { cardId } });
		expect(write).toEqual({
			name: "tedix__snooze_work_interactions",
			input: {
				requestId: cardId,
				expectedVersion: 3,
				until: expect.any(String),
			},
		});
		const until = Date.parse(String(write?.input.until));
		expect(until).toBeGreaterThanOrEqual(before + 7_200_000);
		expect(until).toBeLessThanOrEqual(Date.now() + 7_200_000);
	});
});
