import { expect, it, mock, spyOn } from "bun:test";
import { BillingAdmissionError } from "../billing-policy-denial.js";
import { logTediSourceFailure } from "../context-failure-log.js";
import {
	brainDigestBillingDeferral,
	isBrainDigestDeferred,
} from "./brain-digest-deferral.js";
import { compileBrainDigest } from "./brain-digest.js";
import type { LlmClient } from "./llm-client.js";
import type { PlatformClient } from "./platform-client.js";

function makePlatform(
	facts: Array<{ summary: string; domain?: string }>,
	domainMap = new Map<string, string>(),
): Pick<PlatformClient, "getDomains" | "memorySearch"> {
	const results = facts.map((fact, index) => ({
		factId: `fact-${index}`,
		score: 0.9,
		fact,
	}));
	return {
		getDomains: async () => domainMap,
		memorySearch: async () => ({ results }),
	};
}

const facts = [
	{ summary: "Redis caches sessions for 30 minutes" },
	{ summary: "The connection pool allows 20 clients" },
	{ summary: "The API permits 100 requests per minute" },
];
const modelDigest = `## Knowledge Digest\n\n${facts.map(({ summary }) => `- ${summary}`).join("\n")}`;

it("restores omitted facts within the digest budget and reports overflow", async () => {
	const sourceFacts = Array.from({ length: 22 }, (_, index) => ({
		summary: `Config entry ${index + 1} sets a separate worker limit`,
	}));
	const digest = await compileBrainDigest(makePlatform(sourceFacts), {
		model: "stub",
		llm: {
			chat: async () => ({
				content: `## Knowledge Digest\n\n- ${sourceFacts[0]!.summary}`,
			}),
		},
	});

	expect(digest?.summary).toContain(sourceFacts[20]!.summary);
	expect(digest?.summary).not.toContain(sourceFacts[21]!.summary);
	expect(digest?.droppedFactIds).toEqual([sourceFacts[21]!.summary]);
});

it("reuses an unchanged digest without another inference call", async () => {
	const platform = makePlatform(facts);
	const chat = mock(async () => ({ content: modelDigest }));
	const options = { llm: { chat }, model: "stub" };
	const first = await compileBrainDigest(platform, options);
	const second = await compileBrainDigest(platform, {
		...options,
		previousDigest: first,
	});

	expect(second).toBe(first);
	expect(chat).toHaveBeenCalledTimes(1);
});

it("deduplicates overlapping searches and groups named, mapped, and unassigned facts", async () => {
	const domainId = "550e8400-e29b-41d4-a716-446655440000";
	const platform = makePlatform(
		[
			{ ...facts[0]!, domain: "benchmark" },
			{ ...facts[1]!, domain: domainId },
			facts[2]!,
		],
		new Map([
			[domainId, "infrastructure"],
			["another-id", "operations"],
		]),
	);
	const chat = mock<LlmClient["chat"]>(async () => ({ content: modelDigest }));
	const digest = await compileBrainDigest(platform, {
		llm: { chat },
		model: "stub",
	});

	expect(digest?.factCount).toBe(3);
	expect(digest?.domains).toEqual(["benchmark", "infrastructure"]);
	const prompt = chat.mock.calls[0]?.[0].messages.find(
		(message) => message.role === "user",
	)?.content;
	expect(prompt).toContain(`### benchmark\n- ${facts[0]!.summary}`);
	expect(prompt).toContain(`### infrastructure\n- ${facts[1]!.summary}`);
	expect(prompt).toContain(`### general\n- ${facts[2]!.summary}`);
});

it("requests markdown and falls back to source facts after a provider error", async () => {
	const error = spyOn(console, "error").mockImplementation(() => {});
	const chat = mock<LlmClient["chat"]>(async () => {
		throw new Error("Azure OpenAI observer obs-mini: 429 Too Many Requests");
	});
	try {
		const digest = await compileBrainDigest(makePlatform(facts), {
			llm: { chat },
			model: "obs-mini",
		});

		expect(digest?.summary).toContain(facts[0]!.summary);
		expect(chat).toHaveBeenCalledWith(
			expect.objectContaining({ responseFormatJson: false }),
		);
		expect(error).toHaveBeenCalledWith(
			"[brain-bridge] Brain digest LLM error",
			expect.objectContaining({
				model: "obs-mini",
				reason: "provider",
				status: 429,
			}),
		);
	} finally {
		error.mockRestore();
	}
});

it("propagates a billing refusal and resumes eligibility at the next UTC month", async () => {
	const billingCode = "monthly_credit_limit_reached";
	const refusal = new BillingAdmissionError(
		billingCode,
		`Inference blocked by billing policy: ${billingCode}`,
	);
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		await expect(
			compileBrainDigest(makePlatform(facts), {
				model: "obs-mini",
				llm: {
					chat: async () => {
						throw refusal;
					},
				},
			}),
		).rejects.toBe(refusal);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			"[brain-bridge] Brain digest refused by billing",
			expect.objectContaining({ reason: "billing_policy_denied", billingCode }),
		);
	} finally {
		warn.mockRestore();
	}

	const deferral = brainDigestBillingDeferral(refusal, Date.UTC(2026, 11, 15));
	const january = Date.UTC(2027, 0, 1);
	expect(isBrainDigestDeferred(deferral ?? undefined, january - 1)).toBe(true);
	expect(isBrainDigestDeferred(deferral ?? undefined, january)).toBe(false);
});

it("recognizes a billing refusal in source logs after an RPC strips its type", () => {
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		logTediSourceFailure(
			"brain_bridge",
			"query",
			new Error(
				"Inference blocked by billing policy: monthly_credit_limit_reached",
			),
		);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedi.context.source_failed",
				source: "brain_bridge",
				exception: { type: "BillingAdmissionError" },
			}),
		);
	} finally {
		warn.mockRestore();
	}
});
