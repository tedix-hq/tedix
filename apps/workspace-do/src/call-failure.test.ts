import { expect, test } from "bun:test";
import {
	RuntimeEntitlementDenialCodeSchema,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { z } from "zod";
import { halfCharacterPath } from "@tedix/api-contract/utils/half-character-path";
import { callFailureText, unsavableTextError } from "./call-failure";
import {
	plainTurnError,
	stepFailure,
	turnFailure,
	turnFailureReason,
} from "./turn-failure";

test("refusals locate unpaired surrogates without repeating invalid text", () => {
	const message = unsavableTextError([
		{ content: { blocks: [{ text: "whole 😀" }, { text: "half \ud83d" }] } },
	]);
	expect(message).toContain("content.blocks[1].text");
	expect(halfCharacterPath(message)).toBeNull();
	expect(unsavableTextError(["fine", "low \ude00 here"])).toContain("[1]");
	expect(unsavableTextError(["\ud83d"])).toBeTruthy();
	const badKey = unsavableTextError([{ ["\ud83d"]: 1 }]);
	expect(badKey).toBeTruthy();
	expect(halfCharacterPath(badKey)).toBeNull();
});

test("whole characters, numbers and empty values pass", () => {
	expect(
		unsavableTextError([
			{
				text: "😀 naïve 日本語 \u0000",
				rows: [[1, null, true, "👩‍👩‍👧"]],
				missing: undefined,
			},
		]),
	).toBeNull();
});

test("refused arguments read as fields, not as a JSON dump", () => {
	const schema = z.object({
		expectedRevision: z.number(),
		content: z.object({ blocks: z.array(z.string()) }),
	});
	const refused = schema.safeParse({
		expectedRevision: "1",
		content: { blocks: "no" },
	});
	if (refused.success) throw new Error("The arguments should be refused");
	const text = callFailureText(refused.error);
	expect(text).toContain("expectedRevision");
	expect(text).toContain("content.blocks");
	expect(text).not.toContain("{");
});

test("thrown values retain diagnostic information even when serialization fails", () => {
	expect(callFailureText(new TypeError(""))).toBe("TypeError");
	expect(callFailureText({ code: "E_LOCKED" })).toContain("E_LOCKED");
	expect(callFailureText(undefined)).toContain("undefined");
	expect(callFailureText("")).toBeTruthy();
	const loop: Record<string, unknown> = {};
	loop.self = loop;
	expect(callFailureText(loop)).toBeTruthy();
});

test("long Error messages and thrown strings are capped at 2,000 characters", () => {
	const message = "revision_conflict".padEnd(2_001, "x");
	const expected = message.slice(0, 2_000);
	expect(callFailureText(new Error(message))).toBe(expected);
	expect(callFailureText(message)).toBe(expected);
});

test.each([
	[
		'410: {"message":"AiError: Model has been deprecated"}',
		"model_unavailable",
	],
	["429 Too Many Requests", "model_busy"],
	["Request timed out after 120000ms", "timeout"],
	["TypeError: fetch failed", "other"],
	["Stopped: no live executor for this turn.", "interrupted"],
	["Durable Object reset because its code was updated.", "interrupted"],
	[
		'model returned no answer: @cf/zai-org/glm-5.3 stopped with "length" after 16000 output tokens, all of them reasoning',
		"no_answer",
	],
	[
		"Connection error.: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
		"service",
	],
])("a failed reply classifies %s without exposing it", (raw, kind) => {
	const failure = turnFailure(raw);
	expect(failure.errorKind).toBe(kind);
	expect(failure.error).not.toContain(raw);
	expect(failure.error).toMatch(/^[^{}"]+$/);
});

test("a failed reply keeps a reason already written for a person", () => {
	const reason = "This chat was moved. Open it in its new workspace.";
	expect(turnFailure(reason)).toEqual({ error: reason, errorKind: "other" });
});

test.each(RuntimeEntitlementDenialCodeSchema.options)(
	"a reply refused with %s says why, not that the model is busy",
	(code) => {
		const reason = runtimeInferenceDenialMessage(
			code,
			"An organization owner can add one on Settings > Providers.",
		);
		expect(turnFailure(reason)).toEqual({ error: reason, errorKind: "other" });
		expect(plainTurnError(reason)).not.toContain(code);
	},
);

test("a refused reply leaves out detail not written for a person", () => {
	const reason = runtimeInferenceDenialMessage("provider_key_unavailable");
	expect(turnFailure(`${reason} 401: {"message":"bad"}`).error).toBe(reason);
});

test.each([
	["monthly_credit_limit_reached", "credit_or_plan_limit"],
	["provider_spend_limit_unverifiable", "credit_or_plan_limit"],
	["model_tier_not_allowed", "credit_or_plan_limit"],
	["entitlement_inactive", "permission_refused"],
	["FORBIDDEN", "permission_refused"],
	["model_route_unavailable", "model_unavailable"],
	["future_credit_refusal", "other"],
])("a structured %s refusal logs only its reason", (code, reason) => {
	// Identical wording deliberately cannot classify these different gates.
	const text = "This reply cannot continue. Pick another model and try again.";
	const error = Object.assign(new Error(text), { code });
	expect(turnFailureReason(error)).toBe(reason);
	expect(turnFailure(error.message)).toEqual({
		error: text,
		errorKind: "other",
	});
	expect(JSON.stringify({ reason: turnFailureReason(error) })).not.toContain(
		text,
	);
});

test("an unknown failure stays other without changing the chat response", () => {
	const error = new Error("TypeError: fetch failed");
	expect(turnFailureReason(error)).toBe("other");
	expect(turnFailure(error.message)).toEqual({
		error: "Something went wrong, so this reply stopped. Try again.",
		errorKind: "other",
	});
});

test("a failed step sends a database error only as its detail", () => {
	const raw =
		'Failed query: select "id", "organization_id" from "os_gadgets" where "id" = ?';
	const step = stepFailure(raw);
	expect(step.detail).toBe(raw);
	expect(step.error).toBeTruthy();
	expect(step.error).not.toMatch(/query|select|organization_id|os_gadgets/i);
});

test("a missing project reads as a question, without the project list", () => {
	const step = stepFailure(
		"Which project is this for? Ask the person and pass its projectId. Candidates: APP Example database (11111111-1111-4111-8111-111111111111)",
	);
	expect(step.error).toMatch(/^Which project is this for\?/);
	expect(JSON.stringify(step)).not.toMatch(/Candidates|Example database/);
	expect(stepFailure("Failed query: select 1").error).not.toContain("project");
});

test("a step awaiting approval stays identifiable", () => {
	const { error } = stepFailure("Approval required: deleting a file");
	expect(error).toMatch(/approval/i);
	expect(error).not.toContain("deleting a file");
});

test("a step the assistant filled in wrongly says so, without the raw error", () => {
	const raw = 'Invalid layoutSpec: Unknown layout element "chart".';
	const step = stepFailure(raw, true);
	expect(step.detail).toBe(raw);
	expect(step.error).toMatch(/assistant.*Nothing was changed/);
	expect(stepFailure("Failed query: select 1").error).not.toMatch(
		/Nothing was changed/,
	);
});
