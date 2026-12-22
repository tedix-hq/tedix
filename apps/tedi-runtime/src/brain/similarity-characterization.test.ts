import type { CrystallizationState } from "@tedix/context-core/crystallizer";
import type { Observation } from "@tedix/context-core/types";
import { describe, expect, it, vi } from "bun:test";
import { entityHash, observationHash } from "./bridge.js";
import { compileDirectives } from "./compiler.js";
import { crystallize } from "./crystallizer.js";
import type { PlatformClient } from "./platform-client.js";
import { runRationaleBridge } from "./rationale-bridge.js";
import type { RationaleBridgeState } from "./rationale-stores.js";

function observation(overrides: Partial<Observation>): Observation {
	return {
		type: "decision",
		priority: "high",
		content: "Prefetch manifest checkpoints nightly",
		details: [],
		date: "2026-08-19",
		time: "10:00:00",
		...overrides,
	} as Observation;
}

function makeStateStore() {
	let state: RationaleBridgeState = { records: [] };
	return {
		load: async () => state,
		save: async (next: RationaleBridgeState) => {
			state = next;
		},
	};
}

function makePlatform() {
	let nextId = 0;
	return {
		memorySearch: vi.fn(async () => ({ results: [] })),
		createRationaleRecord: vi.fn(async () => ({ id: `r-${nextId++}` })),
		completeRationaleRecord: vi.fn(async () => ({})),
	} as unknown as PlatformClient;
}

describe("rationale-bridge semantic dedup ratio (characterization)", () => {
	const base = "Prefetch manifest checkpoints nightly";

	it("keeps five repeats, then skips observations with at least half their words in common", async () => {
		const platform = makePlatform();
		const stateStore = makeStateStore();

		await runRationaleBridge({
			newObservations: [
				...Array.from({ length: 6 }, () => observation({ content: base })),
				// Half of the incoming words match, but only a quarter of the stored words.
				observation({ content: "Prefetch hourly" }),
				observation({ content: "Prefetch gateway credentials" }),
			],
			platform,
			stateStore,
		});

		const created = (
			platform.createRationaleRecord as ReturnType<typeof vi.fn>
		).mock.calls.map((call) => (call[0] as { action: string }).action);
		expect(created).toEqual([
			...Array.from({ length: 5 }, () => base),
			"Prefetch gateway credentials",
		]);
	});
});

describe("rationale-bridge completion overlap (characterization)", () => {
	const base = "Prefetch manifest checkpoints nightly";

	async function runFailureCase(errorContent: string): Promise<number> {
		const platform = makePlatform();
		const stateStore = makeStateStore();
		await runRationaleBridge({
			newObservations: [
				observation({ content: base }),
				observation({ type: "error", content: errorContent }),
			],
			platform,
			stateStore,
		});
		return (platform.completeRationaleRecord as ReturnType<typeof vi.fn>).mock
			.calls.length;
	}

	it("completes as failure at keyword overlap >= 3", async () => {
		// {prefetch, manifest, checkpoints, failed} → 3 shared tokens.
		expect(await runFailureCase("Prefetch manifest checkpoints failed")).toBe(
			1,
		);
	});

	it("does not complete at overlap 2", async () => {
		expect(await runFailureCase("Prefetch manifest failed")).toBe(0);
	});
});

describe("crystallizer skill dedup overlap (characterization)", () => {
	const pattern = {
		key: "validate|manifest|checkpoints",
		representative: "Validate manifest checkpoints before deploy",
		observations: [
			observation({
				type: "procedural",
				content: "Validate manifest checkpoints before deploy of the bundle",
			}),
			observation({
				type: "procedural",
				content: "Audit manifest checksums after staging the widget bundle",
			}),
		],
		crystallized: false,
	};

	function crystallizerPlatform(existingTitle: string) {
		return {
			findSkills: vi.fn(async () => ({
				entries: [{ id: "skill-1", title: existingTitle, summary: "" }],
			})),
			improveSkill: vi.fn(async () => ({})),
			recordSkill: vi.fn(async () => ({ entry: { id: "skill-new" } })),
		} as unknown as PlatformClient;
	}

	it("refines an existing skill at keyword overlap >= 3", async () => {
		// Skill text {validate, manifest, deploy} vs representative set
		// {validate, manifest, checkpoints, before, deploy} → 3.
		const platform = crystallizerPlatform("Validate manifest deploy");
		const state = { patterns: {} } as CrystallizationState;
		const result = await crystallize(pattern, state, platform);
		expect(platform.improveSkill).toHaveBeenCalledTimes(1);
		expect(platform.recordSkill).not.toHaveBeenCalled();
		expect(result?.muscleId).toBe("skill-1");
		expect(state.patterns[pattern.key]?.muscleId).toBe("skill-1");
	});

	it("leaves the pattern unrecorded when the refine fails, so it is retried", async () => {
		const platform = crystallizerPlatform("Validate manifest deploy");
		(platform.improveSkill as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error("upstream 503"),
		);
		const state = { patterns: {} } as CrystallizationState;
		const result = await crystallize(pattern, state, platform, {
			log: () => {},
		});
		expect(result).toBeNull();
		expect(state.patterns).toEqual({});
	});

	it("records a draft skill below overlap 3", async () => {
		// {validate, gateway, rotation} → overlap 1.
		const platform = crystallizerPlatform("Validate gateway rotation");
		await crystallize(pattern, { patterns: {} }, platform);
		expect(platform.improveSkill).not.toHaveBeenCalled();
		expect(platform.recordSkill).toHaveBeenCalledTimes(1);
	});
});

describe("persisted hash framings (characterization)", () => {
	it("observationHash: sha256('type:lowercased trimmed content') sliced to 16", () => {
		expect(observationHash(observation({ content: "Pinned Content " }))).toBe(
			"c3db35983f4fe16e",
		);
	});

	it("entityHash: sha256('entity:type:lowercased trimmed name') sliced to 16", () => {
		expect(entityHash("tool", "Wrangler ")).toBe("ade3a1226575456e");
	});

	it("rationale episode idempotency key: turn-episode:sha256(runId) sliced to 16", async () => {
		const platform = makePlatform();
		const stateStore = makeStateStore();
		await runRationaleBridge({
			newObservations: [
				observation({
					type: "episode",
					content: "Deploy of the manifest bundle succeeded end to end",
					outcomeStatus: "success",
				} as Partial<Observation>),
			],
			platform,
			stateStore,
			correlation: { runId: "run-hash-pin" },
		});
		const call = (platform.createRationaleRecord as ReturnType<typeof vi.fn>)
			.mock.calls[0]?.[0] as { idempotencyKey?: string };
		expect(call?.idempotencyKey).toBe("turn-episode:3dfc40e77c8fb2c2");
	});
});

describe("directive promotion", () => {
	it.each([
		{ count: 3, outcomeStatus: "success", strengths: ["always"] },
		{ count: 4, outcomeStatus: "failure", strengths: [] },
		{ count: 5, outcomeStatus: "failure", strengths: ["never"] },
	])(
		"compiles $count $outcomeStatus records",
		async ({ count, outcomeStatus, strengths }) => {
			const records = Array.from({ length: count }, (_, i) => ({
				id: `rec-${i}`,
				action: "Deploy the widget bundle to staging",
				category: "deployment",
				outcomeStatus,
			}));
			const platform = {
				getRationaleChain: async () => ({ data: records }),
			} as unknown as PlatformClient;
			const directives = await compileDirectives({
				platform,
				logger: { log: () => {} },
			});
			expect(directives.map((directive) => directive.strength)).toEqual(
				strengths,
			);
		},
	);
});
