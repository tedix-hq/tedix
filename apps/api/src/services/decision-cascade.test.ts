import { describe, expect, it, vi } from "vite-plus/test";
import candidate from "@tedix/api-contract/assets/decision-cascade.v1.json";
import {
	DecisionCascadePolicySchema,
	readDecisionCascadePolicy,
	type CascadeReceipt,
} from "@tedix/api-contract/schemas/decision-cascade";
import {
	evaluateDecisionCascade,
	type CascadeAdapters,
	type CascadeDispatch,
	type CascadeInput,
	type CascadeResponse,
} from "./decision-cascade";

const policy = DecisionCascadePolicySchema.parse({
	...candidate,
	mode: "evaluate",
});
const input: CascadeInput = {
	request: "Does the exact revision have delivery evidence?",
	labels: ["SUPPORTED", "UNKNOWN"],
	evidence: [
		{
			id: "readback",
			revision: "2",
			excerpt: "Revision 2 delivered and acknowledged.",
		},
	],
	risky: false,
	reserved: false,
	synthesis: false,
};
const judgment = {
	label: "SUPPORTED",
	confidence: 0.95,
	citations: [{ id: "readback", revision: "2" }],
};
function harness(values: unknown[] = []) {
	let calls = 0;
	const dispatch = vi.fn(
		async (request: CascadeDispatch): Promise<CascadeResponse> => {
			const value = values[calls];
			calls++;
			return {
				status: "ok",
				value:
					value ??
					(request.tier === "judgment"
						? judgment
						: {
								...judgment,
								brief: "Revision 2 has matching delivery evidence.",
							}),
				receipt: receipt(request.model, `execution-${calls}`),
			};
		},
	);
	return {
		dispatch,
		validateCitations: vi.fn(() => true),
	} satisfies CascadeAdapters;
}
function receipt(model: string, id: string): CascadeReceipt {
	return {
		executionId: id,
		requestedModel: model,
		resolvedModel: model,
		latencyMs: 10,
		costMicros: 5,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		usagePersisted: true,
	};
}

describe("decision cascade evaluation boundary", () => {
	it("ships off; absent, invalid and rolled-back config never enables calls", async () => {
		const adapters = harness();
		expect(readDecisionCascadePolicy({})).toBeNull();
		expect(
			readDecisionCascadePolicy({
				decisionCascade: { ...candidate, mode: "enforce" },
			}),
		).toBeNull();
		expect(
			readDecisionCascadePolicy({ decisionCascade: candidate }),
		).toBeNull();
		expect(
			(
				await evaluateDecisionCascade(
					DecisionCascadePolicySchema.parse(candidate),
					input,
					adapters,
				)
			).status,
		).toBe("off");
		expect(adapters.dispatch).not.toHaveBeenCalled();
	});
	it("reserved acts do not acquire approval through votes", async () => {
		const adapters = harness();
		expect(
			await evaluateDecisionCascade(
				policy,
				{ ...input, reserved: true, risky: true },
				adapters,
			),
		).toMatchObject({ status: "reserved", authorized: false, receipts: [] });
		expect(adapters.dispatch).not.toHaveBeenCalled();
	});
	it.each(["budget", "admission", "accounting"] as const)(
		"stops on %s without escalation",
		async (reason) => {
			const adapters = harness();
			adapters.dispatch.mockResolvedValueOnce({ status: "blocked", reason });
			expect(
				await evaluateDecisionCascade(policy, input, adapters),
			).toMatchObject({ status: "stopped", reason });
			expect(adapters.dispatch).toHaveBeenCalledTimes(1);
		},
	);
});
