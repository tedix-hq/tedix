import type { Observation } from "@tedix/context-core/types";
import { describe, expect, it, vi } from "bun:test";
import type { PlatformClient } from "./platform-client";
import {
	type RationaleBridgeOptions,
	prefetchRationaleEvidence,
	runRationaleBridge,
} from "./rationale-bridge";
import type { RationaleBridgeState } from "./rationale-stores";

function observation(overrides: Partial<Observation> = {}): Observation {
	return {
		type: "decision",
		priority: "high",
		content: "Install Firecrawl app for acme org config",
		details: [],
		date: "2026-06-28",
		time: "16:00:00",
		...overrides,
	};
}

const installFailed = observation({
	type: "error",
	content: "Firecrawl install failed for acme org config",
});
const installSucceeded = observation({
	type: "procedural",
	priority: "medium",
	content: "Firecrawl install completed for acme org config",
});

function setupBridge(state: RationaleBridgeState = { records: [] }) {
	let nextId = 0;
	const platform = {
		memorySearch: vi.fn<PlatformClient["memorySearch"]>(async () => ({
			results: [],
		})),
		createRationaleRecord: vi.fn<PlatformClient["createRationaleRecord"]>(
			async () => ({ id: `rationale-${++nextId}`, outcomeStatus: "pending" }),
		),
		completeRationaleRecord: vi.fn<PlatformClient["completeRationaleRecord"]>(
			async () => ({}),
		),
		getRationaleRecord: vi.fn<PlatformClient["getRationaleRecord"]>(),
	};
	const stateStore = {
		load: async () => structuredClone(state),
		save: async (next: RationaleBridgeState) => {
			state = structuredClone(next);
		},
	};
	return {
		...platform,
		stateStore,
		run: (
			newObservations: Observation[],
			correlation?: RationaleBridgeOptions["correlation"],
			prefetchedEvidence?: RationaleBridgeOptions["prefetchedEvidence"],
		) =>
			runRationaleBridge({
				newObservations,
				correlation,
				prefetchedEvidence,
				platform: platform as unknown as PlatformClient,
				stateStore,
				logger: { log: () => {} },
			}),
	};
}

describe("runRationaleBridge", () => {
	it("neither creates records nor recalls memory for ineligible observations", async () => {
		const bridge = setupBridge();
		await bridge.run([
			observation({ priority: "low" }),
			observation({
				content:
					"The assistant returned a successful completion payload for the requested rationale record mutation.",
			}),
			observation({
				content:
					"Executed tedix.complete_rationale_records for the Acme cleanup.",
			}),
			observation({
				content:
					"For this workflow, the next safe action is to stay read-only and do not publish or mutate public CMS content without a separate approval.",
			}),
		]);

		expect(bridge.createRationaleRecord).not.toHaveBeenCalled();
		expect(bridge.memorySearch).not.toHaveBeenCalled();
	});

	it("links the decision to execution and only completes it on matching run correlation", async () => {
		const bridge = setupBridge();
		const correlation = {
			traceId: "trace-a",
			runId: "run-a",
			toolCallRefs: ["run-a:step:0:0:install_app"],
			sourceSessionId: "session-a",
		};
		await bridge.run([observation()], correlation);
		expect(bridge.createRationaleRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: correlation.runId,
				toolCallRefs: correlation.toolCallRefs,
				evidence: expect.objectContaining({
					runId: correlation.runId,
					traceId: correlation.traceId,
				}),
			}),
		);

		await bridge.run([installFailed], { ...correlation, runId: "run-b" });
		await bridge.run([installFailed], { ...correlation, traceId: "trace-b" });
		expect(bridge.completeRationaleRecord).not.toHaveBeenCalled();

		await bridge.run([installFailed], correlation);
		expect(bridge.completeRationaleRecord).toHaveBeenCalledWith(
			expect.objectContaining({ id: "rationale-1", outcomeStatus: "failure" }),
		);
		expect((await bridge.stateStore.load()).records).toEqual([]);
	});

	it("starts recall before rationale writes and shares it across decisions", async () => {
		const bridge = setupBridge();
		bridge.memorySearch.mockResolvedValue({
			results: [{ factId: "fact-1", score: 0.9 }],
		});
		const observations = [
			observation(),
			observation({ content: "Archive the stale onboarding checklist" }),
		];
		const prefetched = prefetchRationaleEvidence(
			bridge as unknown as PlatformClient,
			observations,
		);
		expect(bridge.memorySearch).toHaveBeenCalledOnce();
		expect(bridge.createRationaleRecord).not.toHaveBeenCalled();
		await bridge.run(observations, undefined, prefetched);

		expect(bridge.memorySearch).toHaveBeenCalledOnce();
		const query = bridge.memorySearch.mock.calls[0]?.[0];
		expect(query).toContain("Firecrawl");
		expect(query).toContain("onboarding checklist");
		const evidence = expect.objectContaining({
			factIds: ["fact-1"],
			retrievalQuery: query,
		});
		expect(
			bridge.createRationaleRecord.mock.calls.map(([input]) => input.evidence),
		).toEqual([evidence, evidence]);
	});

	it("records same-turn procedural success once even when the run contains an error and an episode", async () => {
		const bridge = setupBridge();
		const result = await bridge.run(
			[
				observation(),
				installFailed,
				installSucceeded,
				observation({
					type: "episode",
					content: "Installation reached a terminal response",
					outcomeStatus: "partial",
				}),
			],
			{ runId: "run-recovered" },
		);

		expect(bridge.createRationaleRecord).toHaveBeenCalledOnce();
		expect(bridge.completeRationaleRecord.mock.calls).toEqual([
			[
				{
					id: "rationale-1",
					outcome: installSucceeded.content,
					outcomeStatus: "success",
					proofRef: { kind: "run", ref: "run-recovered" },
				},
			],
		]);
		expect(result.recordIds).toEqual(["rationale-1"]);
	});

	it("waits for the monitoring window before inferring success without run proof", async () => {
		vi.useFakeTimers();
		try {
			const bridge = setupBridge();
			const correlation = { traceId: "trace-1", sourceSessionId: "session-a" };
			await bridge.run([observation(), installSucceeded], correlation);
			expect(bridge.completeRationaleRecord).not.toHaveBeenCalled();

			vi.advanceTimersByTime(6 * 60_000);
			await bridge.run([installSucceeded], correlation);
			expect(bridge.completeRationaleRecord).toHaveBeenCalledWith(
				expect.objectContaining({
					id: "rationale-1",
					outcomeStatus: "success",
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("projects a low-priority episode with execution links and a stable retry key", async () => {
		const bridge = setupBridge();
		const observations = [
			observation({
				type: "episode",
				priority: "low",
				content: "Cron health read completed for all six schedules",
				outcomeStatus: "success",
			}),
		];
		const correlation = {
			runId: "run-episode",
			workItemId: "work-1",
			toolCallRefs: ["run-episode:step:0:0:tedix_mcp_code"],
		};

		await bridge.run(observations, correlation);
		await bridge.run(observations, correlation);

		const key = bridge.createRationaleRecord.mock.calls[0]?.[0].idempotencyKey;
		expect(key).toEqual(expect.any(String));
		const episode = expect.objectContaining({
			...correlation,
			idempotencyKey: key,
			outcomeStatus: "success",
			evidence: expect.objectContaining({ kind: "turn_execution_episode" }),
		});
		expect(bridge.createRationaleRecord.mock.calls).toEqual([
			[episode],
			[episode],
		]);
	});

	it("defaults a standalone episode without a verdict to partial", async () => {
		const bridge = setupBridge();
		await bridge.run(
			[
				observation({
					type: "episode",
					content: "Delegated inspection reached a terminal response",
				}),
			],
			{ runId: "run-partial" },
		);
		expect(bridge.createRationaleRecord).toHaveBeenCalledWith(
			expect.objectContaining({ outcomeStatus: "partial" }),
		);
	});

	it("settles only the first substantive decision when a run has a terminal episode", async () => {
		const bridge = setupBridge();
		const episode = observation({
			type: "episode",
			content: "Evidence audit reached a bounded terminal result",
			outcomeStatus: "partial",
		});
		await bridge.run(
			[
				observation(),
				observation({ content: "Sample Neo4j only for retrieval health" }),
				episode,
			],
			{ runId: "run-one-row" },
		);

		expect(bridge.createRationaleRecord.mock.calls).toEqual([
			[
				expect.objectContaining({
					action: observation().content,
					idempotencyKey: expect.any(String),
				}),
			],
		]);
		expect(bridge.completeRationaleRecord.mock.calls).toEqual([
			[
				{
					id: "rationale-1",
					outcome: episode.content,
					outcomeStatus: "partial",
					proofRef: { kind: "run", ref: "run-one-row" },
				},
			],
		]);
	});
});

describe("canonical rationale terminal reconciliation", () => {
	const idleTurn = [observation({ type: "preference", priority: "low" })];

	function setupAgedRecord() {
		return setupBridge({
			records: [
				{
					id: "stale-rationale",
					actionHash: "old",
					action: "Old unrelated deployment decision",
					category: "custom",
					createdAt: Date.now() - 9 * 60 * 60_000,
				},
			],
		});
	}

	it("evicts a terminal canonical record without closing it or linking it to the current turn", async () => {
		const bridge = setupAgedRecord();
		bridge.getRationaleRecord.mockResolvedValue({
			id: "stale-rationale",
			outcomeStatus: "unverified",
		});

		const result = await bridge.run(idleTurn);

		expect(bridge.completeRationaleRecord).not.toHaveBeenCalled();
		expect((await bridge.stateStore.load()).records).toEqual([]);
		expect(result.recordIds).toEqual([]);
	});

	it("auto-closes a record still pending in D1 and removes it from monitoring", async () => {
		const bridge = setupAgedRecord();
		bridge.getRationaleRecord.mockResolvedValue({
			id: "stale-rationale",
			outcomeStatus: "pending",
		});

		await bridge.run(idleTurn);

		expect(bridge.completeRationaleRecord).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "stale-rationale",
				outcomeStatus: "partial",
			}),
		);
		expect((await bridge.stateStore.load()).records).toEqual([]);
	});

	it("keeps monitoring when the canonical outcome is unavailable", async () => {
		const bridge = setupAgedRecord();
		bridge.getRationaleRecord.mockRejectedValue(
			new Error("service unavailable"),
		);

		await bridge.run(idleTurn);

		expect(bridge.completeRationaleRecord).not.toHaveBeenCalled();
		expect((await bridge.stateStore.load()).records).toHaveLength(1);
	});

	it("keeps the receipt from idempotent creation without reopening the terminal record", async () => {
		const bridge = setupBridge();
		bridge.createRationaleRecord.mockResolvedValueOnce({
			id: "terminal-rationale",
			outcomeStatus: "failure",
		});

		const result = await bridge.run(
			[
				observation(),
				observation({ type: "episode", content: "Installation completed" }),
			],
			{ runId: "run-replay" },
		);

		expect(bridge.completeRationaleRecord).not.toHaveBeenCalled();
		expect((await bridge.stateStore.load()).records).toEqual([]);
		expect(result.recordIds).toEqual(["terminal-rationale"]);
	});
});
