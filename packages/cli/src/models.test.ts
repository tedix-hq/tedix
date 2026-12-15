import { expect, test } from "bun:test";
import { chatModelRows, renderRows } from "./models";

const check = (filter: string, detail: string) => ({
	filter,
	verdict: "deny",
	reason: filter,
	detail,
	input: { source: "s", configured: true, expected: null, observed: null },
});

const model = (ref: string, over: Record<string, unknown> = {}) => ({
	ref,
	label: ref,
	provider: ref.split("/")[0],
	modelId: ref.split("/")[1],
	selectable: true,
	allowed: true,
	deniedBy: null,
	...over,
});

test("chat model rows match the picker: hidden and plainly denied models are left out, spend-limited ones are listed as unavailable", () => {
	const rows = chatModelRows(
		{
			models: [
				model("openai/a"),
				model("openai/hidden", { selectable: false }),
				model("openai/denied", {
					allowed: false,
					deniedBy: check("org_entitlement", "no plan"),
				}),
				model("anthropic/over", {
					allowed: false,
					deniedBy: check("provider_spend_limit", "Over $5 this month"),
				}),
			],
			routing: { modelRef: "openai/a" },
			personChatModelRef: "openai/a",
		} as never,
		[
			{
				provider: "openai",
				modelId: "a",
				contextTokens: 128000,
				inputUsdPerMillion: 1,
				outputUsdPerMillion: 2,
			} as never,
		],
	);
	expect(rows.map((row) => row.ref)).toEqual(["openai/a", "anthropic/over"]);
	expect(rows[0]).toMatchObject({
		default: true,
		available: true,
		contextTokens: 128000,
		inputUsdPerMillion: 1,
	});
	expect(rows[1]).toMatchObject({
		default: false,
		available: false,
		unavailableReason: "Over $5 this month",
		contextTokens: null,
	});
});

test("the table says which filter emptied it and abbreviates context sizes", () => {
	expect(renderRows([], "openai")).toBe(
		"No chat models from openai are offered.",
	);
	expect(renderRows([])).toBe("No chat models are offered.");
	const row = {
		ref: "openai/a",
		label: "a",
		provider: "openai",
		contextTokens: 200000,
		inputUsdPerMillion: 1,
		outputUsdPerMillion: 2,
		default: true,
		available: true,
		unavailableReason: null,
	};
	const table = renderRows([
		row,
		{ ...row, ref: "openai/b", contextTokens: null },
	]);
	expect(table).toContain("200K");
	expect(table).not.toContain("200000");
});
