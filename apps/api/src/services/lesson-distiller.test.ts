import { describe, expect, it, vi } from "vite-plus/test";
import {
	acceptedRules,
	distillPrompt,
	distillReplies,
	mergeRules,
	modelLessonDistiller,
	parseCitedRules,
	runDistillModel,
	supportedRules,
} from "./lesson-distiller";

const reply = (text: string, session: string, day: number, kind?: string) => ({
	id: session,
	text,
	session,
	occurredAt: `2026-09-${String(day).padStart(2, "0")}T10:00:00.000Z`,
	...(kind ? { kind } : {}),
});

const input = {
	content: "Lessons from user decisions in acme (general, general):",
	scope: { repo: "acme", harness: "general", topic: "general" },
	replies: [
		reply("they are called tedis, not agents", "s1", 1, "correction"),
		reply("again: call them tedis please", "s2", 5, "correction"),
		reply("set crossSessionInbound to accept", "s3", 6, "instruction"),
		reply("Without tools, report only the Tedix context received", "s4", 7),
	],
};

describe("distillReplies", () => {
	it("drops meta prompts and lists telling replies newest first", () => {
		expect(distillReplies(input.replies).map((r) => r.session)).toEqual([
			"s3",
			"s2",
			"s1",
		]);
	});
});

describe("parseCitedRules", () => {
	it("reads rules with their cited replies", () => {
		expect(
			parseCitedRules(
				"Rules:\n- Call them tedis, not agents. [2, 3]\n* Set crossSessionInbound to accept [1]",
			),
		).toEqual([
			{ rule: "Call them tedis, not agents.", cites: [2, 3] },
			{ rule: "Set crossSessionInbound to accept", cites: [1] },
		]);
	});

	it("reads a numbered list and parenthesized citations", () => {
		expect(
			parseCitedRules(
				"Here are the rules:\n\n1. **Answer in plain English.** [20, 76]\n2) Fan out to subagents (replies 3, 9)",
			),
		).toEqual([
			{ rule: "Answer in plain English.", cites: [20, 76] },
			{ rule: "Fan out to subagents", cites: [3, 9] },
		]);
	});

	it("reads NONE as nothing lasting and junk as a failure", () => {
		expect(parseCitedRules("NONE")).toEqual([]);
		expect(parseCitedRules("I cannot help with that")).toBeNull();
	});
});

describe("acceptedRules", () => {
	const replies = distillReplies(input.replies);

	it("keeps a rule two sessions state and drops a one-off instruction", () => {
		expect(
			acceptedRules(
				[
					{ rule: "Call them tedis, not agents.", cites: [2, 3] },
					{ rule: "Set crossSessionInbound to accept.", cites: [1] },
				],
				replies,
			).map((r) => r.rule),
		).toEqual(["Call them tedis, not agents."]);
	});

	it("keeps a rule one reply states as standing", () => {
		expect(
			acceptedRules(
				[{ rule: "Never open pull requests.", cites: [1] }],
				[reply("never open pull requests in this repo", "s9", 1)],
			).map((r) => r.rule),
		).toEqual(["Never open pull requests."]);
	});

	it("drops money and rules the cited replies do not state", () => {
		expect(
			acceptedRules(
				[
					{ rule: "Pay the €3,000 invoice monthly.", cites: [2, 3] },
					{ rule: "Deploy fixes to production.", cites: [2, 3] },
				],
				replies,
			).map((r) => r.rule),
		).toEqual([]);
	});
});

describe("mergeRules", () => {
	it("ranks rules several slices found first and drops repeats", () => {
		expect(
			mergeRules([
				["Fan out to subagents.", "Answer in plain English."],
				["Answer in plain English please.", "Keep the console lean."],
			]),
		).toEqual([
			"Answer in plain English.",
			"Fan out to subagents.",
			"Keep the console lean.",
		]);
	});
});

describe("supportedRules", () => {
	it("needs the rule's words in the source text", () => {
		expect(
			supportedRules(
				["Call them tedis, not agents.", "Commit straight to main."],
				"they are called tedis, not agents",
			),
		).toEqual(["Call them tedis, not agents."]);
	});
});

describe("modelLessonDistiller", () => {
	it("numbers the replies, gives no example rule, and filters the answer", async () => {
		const run = vi.fn(async () => ({
			response:
				"- Call them tedis, not agents. [2, 3]\n- Set crossSessionInbound to accept. [1]",
		}));
		const rules = await modelLessonDistiller({ AI: { run } } as never)(input);
		expect(rules?.map((r) => r.rule)).toEqual(["Call them tedis, not agents."]);
		expect(rules?.[0]?.sources.map((s) => s.id)).toEqual(["s2", "s1"]);
		expect(rules?.[0]?.sources[0]?.text).toBe("again: call them tedis please");
		const prompt = (run.mock.calls[0] as unknown[])[1] as {
			messages: Array<{ content: string }>;
		};
		expect(prompt.messages[0]!.content).toBe(distillPrompt(input));
		expect(prompt.messages[0]!.content).toContain(
			"[3] they are called tedis, not agents",
		);
		expect(prompt.messages[0]!.content).not.toContain("report only");
	});

	it("fails soft", async () => {
		const run = vi.fn(async () => {
			throw new Error("model down");
		});
		expect(
			await modelLessonDistiller({ AI: { run } } as never)(input),
		).toBeNull();
	});
});

describe("runDistillModel", () => {
	it("requests structured JSON and reads the provider's object response", async () => {
		const run = vi.fn().mockResolvedValue({ response: { version: 1 } });
		expect(
			await runDistillModel({ AI: { run } } as never, "summarize", {
				jsonObject: true,
			}),
		).toBe('{"version":1}');
		expect(run.mock.calls[0]?.[1]).toMatchObject({
			response_format: { type: "json_object" },
		});
	});
	it("reports bounded failure reasons without returning provider messages", async () => {
		const onFailure = vi.fn();
		const run = vi
			.fn()
			.mockRejectedValue(new Error("Invalid gateway token: private-value"));
		expect(
			await runDistillModel({ AI: { run } } as never, "summarize", {
				onFailure,
			}),
		).toBeNull();
		expect(onFailure).toHaveBeenCalledWith("model_authorization_failed");
		onFailure.mockClear();
		expect(
			await runDistillModel({} as never, "summarize", { onFailure }),
		).toBeNull();
		expect(onFailure).toHaveBeenCalledWith("model_binding_unavailable");
	});
	it("sends the system prompt and requested reasoning effort to the AI binding", async () => {
		const run = vi.fn().mockResolvedValue({ response: "ok" });
		const text = await runDistillModel({ AI: { run } } as never, "summarize", {
			system: "be brief",
			surface: "capability-distill",
			reasoningEffort: "low",
		});
		expect(text).toBe("ok");
		expect(run.mock.calls[0]?.[1]).toMatchObject({
			reasoning_effort: "low",
			messages: [
				{ role: "system", content: "be brief" },
				{ role: "user", content: "summarize" },
			],
		});
	});
});

it.each([false, true])(
	"uses the Qwen non-thinking switch only when requested (%s)",
	async (nonThinking) => {
		const run = vi
			.fn()
			.mockResolvedValue({ response: { title: "A fictional choice" } });
		expect(
			await runDistillModel({ AI: { run } } as never, "summarize", {
				model: "@cf/qwen/qwen3-30b-a3b-fp8",
				jsonObject: true,
				nonThinking,
			}),
		).toBe('{"title":"A fictional choice"}');
		expect(run.mock.calls[0]?.[1].messages).toEqual([
			{
				role: "user",
				content: nonThinking ? "summarize\n/no_think" : "summarize",
			},
		]);
	},
);
