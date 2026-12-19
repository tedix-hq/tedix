import { RpcCallError } from "@tedix/api-client/internal";
import type {
	Observation,
	ObservationPriority,
} from "@tedix/context-core/types";
import { describe, expect, it, vi } from "bun:test";
import {
	bridgeObservations,
	MAX_CONCURRENT_LEARNS,
	observationHash,
	type BridgeMetrics,
} from "./bridge";
import type { DedupStore } from "./dedup-types";
import type { PlatformClient } from "./platform-client";

function observation(overrides: Partial<Observation>): Observation {
	return {
		type: "procedural",
		priority: "high",
		content: "The active Acme brain-quality baseline was retrieved.",
		details: [],
		date: "2026-06-28",
		time: "17:15:00",
		...overrides,
	} as Observation;
}

function makeDedupStore(): DedupStore {
	const seen = new Set<string>();
	return {
		has: async (key: string) => seen.has(key),
		add: async (key: string) => {
			seen.add(key);
		},
		flush: async () => {},
	};
}

describe("bridgeObservations", () => {
	it("logs safe causes for failed writes and quietly stops at the stage deadline", async () => {
		const budget = new AbortController();
		const deadline = new Error("onBridgeTurn timed out (25s)");
		const rejected = new RpcCallError(
			"memoryGraph/learn",
			403,
			"private API response",
			"Forbidden",
			new Error("private nested cause"),
		);
		const memoryLearn = vi
			.fn()
			.mockRejectedValueOnce(rejected)
			.mockRejectedValueOnce(
				new Error("RPC memoryGraph/learn timed out after 15000ms"),
			)
			.mockImplementationOnce(async () => {
				budget.abort(deadline);
				throw deadline;
			})
			.mockResolvedValueOnce({});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			const bridged = await bridgeObservations({
				observations: [
					observation({ content: "private observation one" }),
					observation({ content: "private observation two" }),
					observation({ content: "private observation three" }),
					observation({
						content: "private observation four",
						entities: [{ type: "person", name: "private entity name" }],
					}),
				],
				minPriority: "medium",
				platform: { memoryLearn } as unknown as PlatformClient,
				dedup: makeDedupStore(),
				learningBudgetSignal: budget.signal,
			});

			expect(bridged).toBe(0);
			expect(error.mock.calls.map(([line]) => line)).toEqual([
				"[brain-bridge] observation write error: RpcCallError: memory learn RPC returned HTTP 403 (Forbidden); budgetStop=false",
				"[brain-bridge] observation write error: Error: memory learn RPC timed out; budgetStop=false",
			]);
			// A write stopped by the stage deadline is expected, not an error,
			// and no observation or entity write starts after the deadline.
			expect(log.mock.calls.map(([line]) => line)).toContain(
				"[brain-bridge] 2/4 observation writes stopped at the bridge stage deadline",
			);
			expect(memoryLearn).toHaveBeenCalledTimes(3);
			expect(JSON.stringify(error.mock.calls)).not.toContain("private");
		} finally {
			error.mockRestore();
			log.mockRestore();
		}
	});

	it("keeps at most two learn writes in flight across observation and entity writes", async () => {
		let inFlight = 0;
		let peak = 0;
		const memoryLearn = vi.fn(async () => {
			peak = Math.max(peak, ++inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight--;
			return {};
		});

		const bridged = await bridgeObservations({
			observations: Array.from({ length: 5 }, (_, index) =>
				observation({
					type: "decision",
					content: `Fictional Co decision ${index}`,
					entities: [{ type: "organization", name: `Fictional Co ${index}` }],
				}),
			),
			minPriority: "medium",
			platform: { memoryLearn } as unknown as PlatformClient,
			dedup: makeDedupStore(),
			logger: { log: vi.fn(), error: vi.fn() },
		});

		expect(bridged).toBe(5);
		expect(memoryLearn).toHaveBeenCalledTimes(10);
		expect(peak).toBe(MAX_CONCURRENT_LEARNS);
	});

	it("forwards the turn evidence beside, not inside, each fact's metadata", async () => {
		const memoryLearn = vi.fn(async () => ({}));
		const sourceEvidence = {
			userTurn: "Please keep deployment reports concise.",
			assistantReply: "Noted: deployment reports stay concise.",
			toolReceipts: [{ tool: "memory_search", outcome: "succeeded" as const }],
		};
		await bridgeObservations({
			observations: [
				observation({
					content: "The operator prefers concise deployment reports.",
					type: "preference",
				}),
			],
			minPriority: "medium",
			platform: { memoryLearn } as unknown as PlatformClient,
			dedup: makeDedupStore(),
			sourceEvidence,
			logger: { log: vi.fn(), error: vi.fn() },
		});
		expect(memoryLearn).toHaveBeenCalledWith(
			expect.objectContaining({ sourceEvidence }),
		);
		const call = memoryLearn.mock.calls[0] as unknown as [
			{ metadata: Record<string, unknown> },
		];
		expect(call[0].metadata).not.toHaveProperty("sourceEvidence");
	});
	it.each([
		["high", ["high"]],
		["medium", ["high", "medium"]],
		["low", ["high", "medium", "low"]],
	] as const)(
		"learns priorities at or above %s and deduplicates repeated observations",
		async (minPriority, expected) => {
			const memoryLearn = vi.fn(async (_input: { summary: string }) => ({}));
			const platform = { memoryLearn } as unknown as PlatformClient;
			const dedup = makeDedupStore();
			const observations = (
				["high", "medium", "low"] satisfies ObservationPriority[]
			).map((priority) =>
				observation({
					type: "preference",
					priority,
					content: `Preferred language for ${priority} priority`,
				}),
			);
			const options = {
				observations,
				minPriority,
				platform,
				dedup,
				logger: { log: vi.fn(), error: vi.fn() },
			};
			expect(await bridgeObservations(options)).toBe(expected.length);
			expect(memoryLearn.mock.calls.map((call) => call[0].summary)).toEqual(
				expected.map(
					(priority) => `Preferred language for ${priority} priority`,
				),
			);
			expect(await bridgeObservations(options)).toBe(0);
			expect(memoryLearn).toHaveBeenCalledTimes(expected.length);
		},
	);

	it("caps observation writes, selecting higher priorities before earlier lower ones", async () => {
		const low = observation({ priority: "low", content: "Low preference" });
		const medium = Array.from({ length: 5 }, (_, index) =>
			observation({
				priority: "medium",
				content: `Medium preference ${index}`,
			}),
		);
		const high = observation({ content: "High preference" });
		const memoryLearn = vi.fn(async ({ summary }: { summary: string }) => {
			if (summary === high.content) throw new Error("unavailable");
			return {};
		});
		const dedup = makeDedupStore();
		const onMetrics = vi.fn();

		const bridged = await bridgeObservations({
			observations: [low, ...medium, high],
			minPriority: "low",
			platform: { memoryLearn } as unknown as PlatformClient,
			dedup,
			logger: { log: vi.fn(), error: vi.fn() },
			onMetrics,
		});

		expect(memoryLearn).toHaveBeenCalledTimes(5);
		expect(memoryLearn.mock.calls.map(([input]) => input.summary)).toEqual([
			high.content,
			...medium.slice(0, 4).map((obs) => obs.content),
		]);
		expect(bridged).toBe(4);
		expect(onMetrics).toHaveBeenCalledWith(
			expect.objectContaining({
				total: 7,
				bridged: 4,
				failed: 1,
				capSkipped: 2,
			}),
		);
		expect(await dedup.has(observationHash(medium[0]!))).toBe(true);
		expect(await dedup.has(observationHash(medium[4]!))).toBe(false);
	});

	it("does not learn controlled-turn procedure observations", async () => {
		const platform = {
			memoryLearn: vi.fn(async () => ({})),
		} as unknown as PlatformClient;

		const bridged = await bridgeObservations({
			observations: [
				observation({}),
				observation({
					content:
						"Executed tedix.complete_rationale_records for the requested rationale update.",
				}),
				observation({
					content:
						"The baseline memory lookup for topic key acme.brain-quality.baseline.current returned one confirmed fact id.",
				}),
				observation({
					content: "The read-only CMS site overview check succeeded.",
					details: [
						"cms_pvp.get_site_overview returned ok=true",
						"no mutation was performed",
					],
				}),
				observation({
					content:
						"For this harness, the agent preserved read-only behavior by limiting execution to lookup and verification calls.",
				}),
				observation({
					content:
						"Home delegated a Tedix memory cleanup request to the agent and required a compact JSON result with attempted, updated, failed, firstFailures, and status.",
					details: [
						"Use Tedix memory tools only",
						"Do not create new memory facts or rationale records",
					],
				}),
				observation({
					content:
						"The cleanup request was reported as completed successfully with all three facts updated and no failures.",
				}),
				observation({
					content:
						"Home delegated a memory cleanup request to the assistant to update four specific procedural memory facts using Tedix memory tools only.",
				}),
				observation({
					content:
						"The assistant completed the requested cleanup by updating all four targeted memory facts and reported success.",
				}),
				observation({
					content:
						"The requested cleanup state was to mark each fact as superseded, background, do_not_inject_automatically, or the closest supported non-injecting inactive cleanup state.",
					details: [
						"No new memory facts or rationale records were to be created",
					],
				}),
				observation({
					content:
						"The request was to use Tedix memory tools only to mark three procedural memory facts as inactive cleanup states without creating new memory facts or rationale records.",
					details: [
						"Mutation limits explicitly forbade new memory facts and rationale records",
					],
				}),
				observation({
					content:
						"The work item was owned directly and required durable progress comments with proof refs, ending with a clear disposition.",
				}),
				observation({
					content:
						"Write exactly one explicit tedi-scoped evidence memory fact for the workflow.",
				}),
			],
			minPriority: "medium",
			platform,
			dedup: makeDedupStore(),
			logger: { log: vi.fn(), error: vi.fn() },
		});

		expect(bridged).toBe(0);
		expect(platform.memoryLearn).not.toHaveBeenCalled();
	});

	it("still learns substantive observations", async () => {
		const platform = {
			memoryLearn: vi.fn(async () => ({})),
		} as unknown as PlatformClient;

		const bridged = await bridgeObservations({
			observations: [
				observation({
					type: "technical",
					content:
						"PromptWatch has no Acme projects configured for marketing observability.",
				}),
			],
			minPriority: "medium",
			platform,
			dedup: makeDedupStore(),
			logger: { log: vi.fn(), error: vi.fn() },
		});

		expect(bridged).toBe(1);
		expect(platform.memoryLearn).toHaveBeenCalledOnce();
	});
});

describe("bridge metrics conservation", () => {
	const logger = { log: vi.fn(), error: vi.fn() };

	it("accounts for every observation and keeps graph writes separate", async () => {
		const capture = { log: vi.fn<(message: string) => void>(), error: vi.fn() };
		const duplicate = observation({ content: "Previously learned preference" });
		const procedure = observation({});
		const offTopic = observation({
			priority: "medium",
			content: "Unrelated bananas",
		});
		const dedup = makeDedupStore();
		await dedup.add(observationHash(duplicate));
		const onMetrics = vi.fn();
		const platform = {
			memoryLearn: vi.fn(async (input: { summary: string }) => {
				if (input.summary === "Failed fact") throw new Error("unavailable");
				return {};
			}),
		} as unknown as PlatformClient;
		await bridgeObservations({
			observations: [
				observation({ priority: "low", content: "Low priority" }),
				procedure,
				duplicate,
				offTopic,
				observation({
					type: "preference",
					content: "Use Spanish",
					entities: [{ type: "organization", name: "Customer" }],
				}),
				observation({ content: "Failed fact" }),
			],
			minPriority: "medium",
			platform,
			dedup,
			logger: capture,
			onMetrics,
			currentTask: "vehicle authorization",
		});
		const gatedLogs = capture.log.mock.calls
			.map(([message]) => message)
			.filter((message) => message.startsWith("[brain-bridge] gated "));
		expect(gatedLogs).toEqual([
			`[brain-bridge] gated turn-procedure observation: type=procedural priority=high hash=${observationHash(procedure)}`,
			`[brain-bridge] gated off-topic observation: type=procedural priority=medium hash=${observationHash(offTopic)}`,
		]);
		expect(onMetrics).toHaveBeenCalledOnce();
		const metrics: BridgeMetrics = onMetrics.mock.calls[0]![0];
		expect(metrics).toEqual({
			total: 6,
			apiDeduplicated: 0,
			bridged: 1,
			failed: 1,
			deduped: 1,
			gated: 2,
			prioritySkipped: 1,
			procedureSkipped: 1,
			offTopicSkipped: 1,
			capSkipped: 0,
			entitiesBridged: 1,
		});
		expect(metrics.total).toBe(
			metrics.bridged +
				metrics.failed +
				metrics.deduped +
				metrics.prioritySkipped +
				metrics.procedureSkipped +
				metrics.offTopicSkipped +
				metrics.capSkipped,
		);
	});

	it.each([
		{ observations: [] },
		{
			observations: [
				observation({ priority: "low", content: "Acknowledgment" }),
			],
		},
	])(
		"emits an explicit zero-write result when nothing is eligible: %j",
		async ({ observations }) => {
			const onMetrics = vi.fn();
			const platform = { memoryLearn: vi.fn() } as unknown as PlatformClient;
			await bridgeObservations({
				observations,
				minPriority: "medium",
				platform,
				dedup: makeDedupStore(),
				logger,
				onMetrics,
			});
			expect(onMetrics).toHaveBeenCalledOnce();
			expect(onMetrics.mock.calls[0]![0]).toMatchObject({
				total: observations.length,
				bridged: 0,
				prioritySkipped: observations.length,
				capSkipped: 0,
			});
			expect(platform.memoryLearn).not.toHaveBeenCalled();
		},
	);

	it("measures new versus repeated short preferences without suppressing learning", async () => {
		const platform = {
			memoryLearn: vi.fn(async () => ({})),
		} as unknown as PlatformClient;
		const dedup = makeDedupStore();
		const results: BridgeMetrics[] = [];
		for (const content of ["Use Spanish", "Use Spanish", "Use English"]) {
			await bridgeObservations({
				observations: [observation({ type: "preference", content })],
				minPriority: "medium",
				platform,
				dedup,
				logger,
				onMetrics: (result) => results.push(result),
			});
		}
		expect(
			results.map(({ bridged, deduped }) => ({ bridged, deduped })),
		).toEqual([
			{ bridged: 1, deduped: 0 },
			{ bridged: 0, deduped: 1 },
			{ bridged: 1, deduped: 0 },
		]);
	});
});

it("reports server deduplication separately from local skips and accepted writes", async () => {
	const metrics = vi.fn();
	const platform = {
		memoryLearn: vi.fn(async () => ({ deduplicated: true })),
	} as unknown as PlatformClient;
	await bridgeObservations({
		observations: [observation({ content: "Use Spanish", type: "preference" })],
		minPriority: "medium",
		platform,
		dedup: makeDedupStore(),
		onMetrics: metrics,
		logger: { log: vi.fn(), error: vi.fn() },
	});
	expect(metrics.mock.calls[0]![0]).toMatchObject({
		bridged: 1,
		apiDeduplicated: 1,
		deduped: 0,
	});
});
