import { RpcCallError } from "@tedix/api-client/internal";
import type { Observation } from "@tedix/context-core/types";
import { describe, expect, it, vi } from "bun:test";
import {
	bridgeObservations,
	observationHash,
	type BridgeOptions,
} from "./bridge";
import type { DedupStore } from "./dedup-types";

function observation(overrides: Partial<Observation> = {}): Observation {
	return {
		type: "procedural",
		priority: "high",
		content: "The active Acme brain-quality baseline was retrieved.",
		details: [],
		date: "2026-06-28",
		time: "17:15:00",
		...overrides,
	};
}

function bridgeFixture() {
	const seen = new Set<string>();
	const dedup: DedupStore = {
		has: async (key: string) => seen.has(key),
		add: async (key: string) => {
			seen.add(key);
		},
		flush: async () => {},
	};
	type Learn = BridgeOptions["platform"]["memoryLearn"];
	const memoryLearn = vi
		.fn<
			(
				input: Parameters<Learn>[0],
			) => Promise<Pick<Awaited<ReturnType<Learn>>, "deduplicated">>
		>()
		.mockResolvedValue({});
	const logger = { log: vi.fn<(message: string) => void>(), error: vi.fn() };

	return {
		dedup,
		logger,
		memoryLearn,
		run: (
			observations: Observation[],
			options: Partial<
				Omit<BridgeOptions, "observations" | "platform" | "dedup">
			> = {},
		) =>
			bridgeObservations({
				observations,
				minPriority: "medium",
				platform: { memoryLearn } as unknown as BridgeOptions["platform"],
				dedup,
				logger,
				...options,
			}),
	};
}

describe("bridgeObservations", () => {
	it("logs safe causes for failed writes and quietly stops at the stage deadline", async () => {
		const { memoryLearn, run } = bridgeFixture();
		const budget = new AbortController();
		const deadline = new Error("onBridgeTurn timed out (25s)");
		const rejected = new RpcCallError(
			"memoryGraph/learn",
			403,
			"private API response",
			"Forbidden",
			new Error("private nested cause"),
		);
		memoryLearn
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(rejected)
			.mockRejectedValueOnce(
				new Error("RPC memoryGraph/learn timed out after 15000ms"),
			)
			.mockImplementationOnce(async () => {
				budget.abort(deadline);
				throw deadline;
			});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			const bridged = await run(
				[
					observation({
						content: "private entity-bearing observation",
						entities: [{ type: "person", name: "private entity name" }],
					}),
					observation({ content: "private forbidden observation" }),
					observation({ content: "private RPC timeout observation" }),
					observation({ content: "private stage timeout observation" }),
					observation({ content: "private queued observation" }),
				],
				{ learningBudgetSignal: budget.signal, logger: undefined },
			);

			expect(bridged).toBe(1);
			expect(error.mock.calls.map(([line]) => line)).toEqual([
				"[brain-bridge] observation write error: RpcCallError: memory learn RPC returned HTTP 403 (Forbidden); budgetStop=false",
				"[brain-bridge] observation write error: Error: memory learn RPC timed out; budgetStop=false",
			]);
			expect(log.mock.calls.map(([line]) => line)).toContain(
				"[brain-bridge] 2/5 observation writes stopped at the bridge stage deadline",
			);
			expect(memoryLearn.mock.calls.map(([input]) => input.summary)).toEqual([
				"private entity-bearing observation",
				"private forbidden observation",
				"private RPC timeout observation",
				"private stage timeout observation",
			]);
			expect(JSON.stringify([error.mock.calls, log.mock.calls])).not.toContain(
				"private",
			);
		} finally {
			error.mockRestore();
			log.mockRestore();
		}
	});

	it("keeps at most two learn writes in flight across observation and entity writes", async () => {
		const { memoryLearn, run } = bridgeFixture();
		let inFlight = 0;
		let peak = 0;
		memoryLearn.mockImplementation(async () => {
			peak = Math.max(peak, ++inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight--;
			return {};
		});

		await run(
			Array.from({ length: 3 }, (_, index) =>
				observation({
					type: "decision",
					content: `Fictional Co decision ${index}`,
					entities: [{ type: "organization", name: `Fictional Co ${index}` }],
				}),
			),
		);

		expect(memoryLearn).toHaveBeenCalledTimes(6);
		expect(peak).toBe(2);
	});

	it("forwards the turn evidence beside, not inside, each fact's metadata", async () => {
		const { memoryLearn, run } = bridgeFixture();
		const sourceEvidence = {
			userTurn: "Please keep deployment reports concise.",
			assistantReply: "Noted: deployment reports stay concise.",
			toolReceipts: [{ tool: "memory_search", outcome: "succeeded" as const }],
		};
		await run(
			[
				observation({
					content: "The operator prefers concise deployment reports.",
					type: "preference",
				}),
			],
			{ sourceEvidence },
		);
		const input = memoryLearn.mock.calls[0]![0];
		expect(input.sourceEvidence).toEqual(sourceEvidence);
		expect(input.metadata).not.toHaveProperty("sourceEvidence");
	});
	it.each([
		["high", ["high"]],
		["medium", ["high", "medium"]],
		["low", ["high", "medium", "low"]],
	] as const)(
		"learns priorities at or above %s",
		async (minPriority, expected) => {
			const { memoryLearn, run } = bridgeFixture();
			const observations = (["high", "medium", "low"] as const).map(
				(priority) =>
					observation({
						type: "preference",
						priority,
						content: priority,
					}),
			);
			await run(observations, { minPriority });
			expect(memoryLearn.mock.calls.map(([input]) => input.summary)).toEqual(
				expected,
			);
		},
	);

	it("caps observation writes, selecting higher priorities before earlier lower ones", async () => {
		const { dedup, memoryLearn, run } = bridgeFixture();
		const low = observation({ priority: "low", content: "Low preference" });
		const medium = Array.from({ length: 5 }, (_, index) =>
			observation({
				priority: "medium",
				content: `Medium preference ${index}`,
			}),
		);
		const high = observation({ content: "High preference" });
		memoryLearn.mockRejectedValueOnce(new Error("unavailable"));
		const onMetrics = vi.fn();

		await run([low, ...medium, high], {
			minPriority: "low",
			onMetrics,
		});

		expect(memoryLearn.mock.calls.map(([input]) => input.summary)).toEqual([
			high.content,
			...medium.slice(0, 4).map((obs) => obs.content),
		]);
		expect(onMetrics).toHaveBeenCalledWith(
			expect.objectContaining({
				capSkipped: 2,
			}),
		);
		expect(await dedup.has(observationHash(medium[0]!))).toBe(true);
		expect(await dedup.has(observationHash(medium[4]!))).toBe(false);
		expect(await dedup.has(observationHash(high))).toBe(false);
	});

	it("filters turn procedures while learning substantive observations", async () => {
		const { memoryLearn, run } = bridgeFixture();
		const fact = observation({
			type: "technical",
			content: "Acme has no projects configured for marketing observability.",
		});

		await run([
			observation({
				content:
					"Executed tedix.complete_rationale_records for the requested update.",
			}),
			observation({
				content: "Checked the CMS site overview.",
				details: ["The read-only check succeeded without mutation."],
			}),
			observation({
				content:
					"Home delegated a memory cleanup request to update four facts.",
			}),
			observation({
				content:
					"The assistant completed the requested cleanup and reported success.",
			}),
			fact,
		]);

		expect(memoryLearn.mock.calls.map(([input]) => input.summary)).toEqual([
			fact.content,
		]);
	});
});

describe("bridge metrics", () => {
	it("accounts separately for rejected, skipped, server-deduplicated, and graph writes", async () => {
		const { dedup, logger, memoryLearn, run } = bridgeFixture();
		const duplicate = observation({ content: "Previously learned preference" });
		const procedure = observation({});
		const offTopic = observation({
			priority: "medium",
			content: "Unrelated bananas",
		});
		await dedup.add(observationHash(duplicate));
		const onMetrics = vi.fn();
		memoryLearn
			.mockResolvedValueOnce({ deduplicated: true })
			.mockRejectedValueOnce(new Error("unavailable"));
		await run(
			[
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
			{ onMetrics, currentTask: "vehicle authorization" },
		);
		const gatedLogs = logger.log.mock.calls
			.map(([message]) => message)
			.filter((message) => message.startsWith("[brain-bridge] gated "));
		expect(gatedLogs).toEqual([
			`[brain-bridge] gated turn-procedure observation: type=procedural priority=high hash=${observationHash(procedure)}`,
			`[brain-bridge] gated off-topic observation: type=procedural priority=medium hash=${observationHash(offTopic)}`,
		]);
		expect(onMetrics.mock.calls).toEqual([
			[
				{
					total: 6,
					apiDeduplicated: 1,
					bridged: 1,
					failed: 1,
					deduped: 1,
					gated: 2,
					prioritySkipped: 1,
					procedureSkipped: 1,
					offTopicSkipped: 1,
					capSkipped: 0,
					entitiesBridged: 1,
				},
			],
		]);
	});

	it("emits an explicit zero-write result when nothing is eligible", async () => {
		const { memoryLearn, run } = bridgeFixture();
		const onMetrics = vi.fn();
		await run([observation({ priority: "low", content: "Acknowledgment" })], {
			onMetrics,
		});
		expect(onMetrics.mock.calls).toMatchObject([
			[{ total: 1, bridged: 0, prioritySkipped: 1 }],
		]);
		expect(memoryLearn).not.toHaveBeenCalled();
	});

	it("measures new versus repeated short preferences without suppressing learning", async () => {
		const { run } = bridgeFixture();
		const onMetrics = vi.fn();
		for (const content of ["Use Spanish", "Use Spanish", "Use English"]) {
			await run([observation({ type: "preference", content })], { onMetrics });
		}
		expect(onMetrics.mock.calls).toMatchObject([
			[{ bridged: 1, deduped: 0 }],
			[{ bridged: 0, deduped: 1 }],
			[{ bridged: 1, deduped: 0 }],
		]);
	});
});
