import type { SelectedKernelModel } from "./llm";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vite-plus/test";
import { type PlanPlannerTarget, planTediAssignments } from "./plan-planner";

function objectModel(object: unknown): SelectedKernelModel {
	return {
		model: new MockLanguageModelV3({
			doGenerate: async () => ({
				finishReason: "stop",
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
				warnings: [],
				content: [{ type: "text", text: JSON.stringify(object) }],
			}),
		}),
		pricingIdentity: null,
		attempts: [],
		forOperation() {
			return { ...this, attempts: [] };
		},
	};
}

const throwingModel: SelectedKernelModel = {
	model: new MockLanguageModelV3({
		doGenerate: async () => {
			throw new Error("boom");
		},
	}),
	pricingIdentity: null,
	attempts: [],
	forOperation() {
		return { ...this, attempts: [] };
	},
};

const TARGETS: PlanPlannerTarget[] = [
	{ id: "tedi-cto", label: "CTO", slug: "cto" },
	{ id: "tedi-cpo", label: "CPO", slug: "cpo" },
];

describe("planTediAssignments", () => {
	it("keeps explicitly labelled branches with their named owners when the model transposes them", async () => {
		const result = await planTediAssignments({
			content: [
				"Branch 1 — CPO (brain-only): Analyze launch risk using supplied facts.",
				"Branch 2 — CTO (hands): Verify the existing workstation marker.",
			].join("\n"),
			targets: TARGETS,
			model: objectModel({
				assignments: [
					{
						ownerId: "tedi-cto",
						objective: "Analyze launch risk using supplied facts.",
					},
					{
						ownerId: "tedi-cpo",
						objective: "Verify the existing workstation marker.",
					},
				],
				dependencies: [],
			}),
		});

		expect(result.objectives?.get("tedi-cpo")).toBe(
			"Analyze launch risk using supplied facts.",
		);
		expect(result.objectives?.get("tedi-cto")).toBe(
			"Verify the existing workstation marker.",
		);
	});

	it("keeps explicitly labelled branches when model planning fails", async () => {
		const result = await planTediAssignments({
			content: [
				"Branch 1 — CPO (brain-only): Analyze launch risk using supplied facts.",
				"Branch 2 — CTO (hands): Verify the existing workstation marker.",
			].join("\n"),
			targets: TARGETS,
			model: throwingModel,
		});

		expect(result.objectives?.get("tedi-cpo")).toBe(
			"Analyze launch risk using supplied facts.",
		);
		expect(result.objectives?.get("tedi-cto")).toBe(
			"Verify the existing workstation marker.",
		);
		expect(result.dependencies).toEqual([]);
	});

	it("drops owner ids not in the provided roster (roster-grounding)", async () => {
		const result = await planTediAssignments({
			content: "split this across CTO and CPO",
			targets: TARGETS,
			model: objectModel({
				assignments: [
					{ ownerId: "tedi-cto", objective: "Do the CTO part." },
					{
						ownerId: "tedi-ghost",
						objective: "Invented owner not on the roster.",
					},
				],
				dependencies: [],
			}),
		});
		expect(result.objectives?.has("tedi-cto")).toBe(true);
		expect(result.objectives?.has("tedi-ghost")).toBe(false);
		expect(result.objectives?.size).toBe(1);
	});
});

/**
 * STEP 3 (a)/(b)/(c) at the INFERENCE layer: planTediAssignments must surface a
 * roster-validated, cycle-pruned DAG of blocking edges keyed by owner id. Direction
 * is BLOCKER → DEPENDENT (`fromOwner` finishes first, `toOwner` waits). The
 * relation/gate end-to-end (mapping these edges to work_item_relations and the
 * Phase-1 dispatch gate) is exercised against real SQLite in plan-dependencies.test.ts.
 */
describe("planTediAssignments — inferred dependencies", () => {
	it("drops edges whose endpoints are off-roster (roster-grounding)", async () => {
		const result = await planTediAssignments({
			content: "x",
			targets: TARGETS,
			model: objectModel({
				assignments: [
					{ ownerId: "tedi-cto", objective: "A." },
					{ ownerId: "tedi-cpo", objective: "B." },
				],
				dependencies: [
					{
						fromOwner: "tedi-cto",
						toOwner: "tedi-ghost",
						reason: "off-roster",
					},
					{
						fromOwner: "tedi-ghost",
						toOwner: "tedi-cpo",
						reason: "off-roster",
					},
				],
			}),
		});
		expect(result.dependencies).toEqual([]);
	});

	it("drops self-edges and de-duplicates repeated edges", async () => {
		const result = await planTediAssignments({
			content: "x",
			targets: TARGETS,
			model: objectModel({
				assignments: [
					{ ownerId: "tedi-cto", objective: "A." },
					{ ownerId: "tedi-cpo", objective: "B." },
				],
				dependencies: [
					{ fromOwner: "tedi-cto", toOwner: "tedi-cto", reason: "self-edge" },
					{ fromOwner: "tedi-cto", toOwner: "tedi-cpo", reason: "real" },
					{ fromOwner: "tedi-cto", toOwner: "tedi-cpo", reason: "duplicate" },
				],
			}),
		});
		expect(result.dependencies).toEqual([
			{ fromOwner: "tedi-cto", toOwner: "tedi-cpo", reason: "real" },
		]);
	});

	it("keeps independent objectives edge-free (no invented dependencies)", async () => {
		const result = await planTediAssignments({
			content: "two unrelated asks",
			targets: TARGETS,
			model: objectModel({
				assignments: [
					{ ownerId: "tedi-cto", objective: "A." },
					{ ownerId: "tedi-cpo", objective: "B." },
				],
				dependencies: [],
			}),
		});
		expect(result.dependencies).toEqual([]);
	});
});
