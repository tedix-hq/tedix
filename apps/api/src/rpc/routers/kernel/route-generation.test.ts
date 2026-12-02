import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vite-plus/test";
import { tracedAi } from "../../../lib/traced-ai";
import {
	kernelRouteGenerationSchema,
	repairRouteDecisionText,
} from "./route-generation";

async function generate(value: unknown, text = JSON.stringify(value)) {
	return (
		await tracedAi.generateObject({
			model: new MockLanguageModelV3({
				doGenerate: async () => ({
					finishReason: "stop",
					usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
					warnings: [],
					content: [{ type: "text", text }],
				}),
			}),
			schema: kernelRouteGenerationSchema,
			repairText: repairRouteDecisionText,
			prompt: "Route the request.",
			maxRetries: 0,
		})
	).object;
}

const details = {
	rationale: "The clerk owns the requested provider read.",
	risk: "medium",
	effortClass: "single_read",
	targetTediId: "11111111-1111-4111-8111-111111111111",
	targetTediLabel: "Archive clerk",
	targetActivityId: null,
	plannedToolIds: [],
	toolIntent: null,
	workflowHint: null,
	clarifyingQuestion: null,
	evidenceExpectation: "A cited provider read.",
};

describe("compact route generation", () => {
	it("requests the route and answer first in the model's JSON schema", async () => {
		const schema = await kernelRouteGenerationSchema.jsonSchema;
		expect(Object.keys(schema.properties ?? {}).slice(0, 2)).toEqual([
			"routeKind",
			"answer",
		]);
	});

	it.each(["prose", "fence"])(
		"validates a single complete route wrapped in %s",
		async (wrapper) => {
			const value = {
				routeKind: "answer_in_home",
				answer: "Ready for Orion.",
				confidence: 0.9,
				details: null,
			};
			const json = JSON.stringify(value);
			const text =
				wrapper === "fence"
					? "```json\n" + json + "\n```"
					: "Here is the route:\n" + json + "\nFinished.";
			expect(await generate(value, text)).toMatchObject({
				routeKind: value.routeKind,
				answer: value.answer,
				confidence: value.confidence,
			});
		},
	);

	it.each(['{"routeKind":', "{} {}", "[{}]", '"text"'])(
		"refuses to invent or choose an object in %s",
		async (text) => {
			expect(await repairRouteDecisionText({ text })).toBeNull();
		},
	);

	it("still rejects invalid action fields after removing presentation text", async () => {
		await expect(
			generate(
				null,
				'Here is the route: {"routeKind":"delegate_tedi","confidence":0.9,"details":null}',
			),
		).rejects.toThrow();
	});

	it("preserves multi-tedi assignments from the model's compact route", async () => {
		const plan = {
			assignments: [
				{ ownerTediId: "review", objective: "Review the draft." },
				{ ownerTediId: "check", objective: "Check the facts." },
			],
			dependencies: [],
		};
		expect(
			await generate({
				routeKind: "propose_tedi_plan",
				confidence: 0.9,
				details: {
					rationale: "Two distinct specialists are needed.",
					risk: "medium",
					plan,
				},
			}),
		).toMatchObject({ routeKind: "propose_tedi_plan", plan });
	});

	it("expands a direct answer without inventing action parameters", async () => {
		const decision = await generate({
			routeKind: "answer_in_home",
			answer: "102",
			confidence: 0.9,
			details: null,
		});
		expect(decision).toMatchObject({
			routeKind: "answer_in_home",
			answer: "102",
			confidence: 0.9,
			risk: "low",
			effortClass: "single_read",
			plannedToolIds: [],
			targetTediId: null,
			toolIntent: null,
			workflowHint: null,
		});
	});

	it("accepts a compact direct answer with omitted inapplicable details", async () => {
		const decision = await generate({
			routeKind: "answer_in_home",
			answer: "The Orion workspace is ready.",
		});
		expect(decision).toMatchObject({
			answer: "The Orion workspace is ready.",
			confidence: 0,
			risk: "low",
			toolIntent: null,
			plannedToolIds: [],
		});
	});

	it.each([false, true])(
		"accepts omitted nullable action fields (compact=%s)",
		async (compact) => {
			const action = {
				rationale: "The operator requested a bounded work item proposal.",
				risk: "medium",
				toolIntent: {
					capability: "work_items.create",
					appSlug: "fictional-work",
				},
			};
			const route = { routeKind: "propose_tool_write", confidence: 0.9 };
			const decision = await generate(
				compact ? { ...route, details: action } : { ...route, ...action },
			);
			expect(decision).toMatchObject({
				...route,
				answer: null,
				targetTediId: null,
				plannedToolIds: [],
				toolIntent: { ...action.toolIntent, connectionStatus: null },
			});
		},
	);

	it.each([undefined, null, "0.9", "high", true, {}])(
		"treats unusable confidence %j as zero without changing action fields",
		async (confidence) => {
			for (const compact of [false, true]) {
				const route = { routeKind: "delegate_tedi", answer: null, confidence };
				const decision = await generate(
					compact ? { ...route, details } : { ...route, ...details },
				);
				expect(decision).toEqual({ ...route, ...details, confidence: 0 });
			}
		},
	);

	it("preserves all supplied delegation parameters", async () => {
		const decision = await generate({
			routeKind: "delegate_tedi",
			answer: null,
			confidence: 0.85,
			details,
		});
		expect(decision).toEqual({
			routeKind: "delegate_tedi",
			answer: null,
			confidence: 0.85,
			...details,
		});
	});

	it.each([
		"delegate_tedi",
		"propose_tool_write",
		"run_workflow",
		"suggest_handoff",
		"ask_human",
	])("refuses missing details for %s", async (routeKind) => {
		for (const details of [null, undefined]) {
			await expect(
				generate({ routeKind, answer: null, confidence: 0.9, details }),
			).rejects.toThrow();
		}
	});

	it("does not let nested fields change the streamed route", async () => {
		const decision = await generate({
			routeKind: "delegate_tedi",
			answer: null,
			confidence: 0.85,
			details: { ...details, routeKind: "answer_in_home" },
		});
		expect(decision.routeKind).toBe("delegate_tedi");
	});

	it("rejects malformed action metadata", async () => {
		await expect(
			generate({
				routeKind: "delegate_tedi",
				answer: null,
				confidence: 0.85,
				details: { ...details, plannedToolIds: "all" },
			}),
		).rejects.toThrow();
	});
});
