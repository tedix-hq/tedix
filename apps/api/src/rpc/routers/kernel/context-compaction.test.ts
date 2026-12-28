import { kernelRuntimeEvents } from "@tedix/db/schema-pg/tables/kernel";
import type { TediSessionMessage } from "@tedix/tedi-session/session-harness";
import { describe, expect, it, vi } from "vite-plus/test";
import { seedCoreOrganizations } from "../../../../test/core-postgres";
import { createApiPostgresFixture } from "../__tests__/api-postgres";
import { assembleHomeContext } from "./context-assembly";
import {
	compactKernelHistory,
	type HistorySummarizer,
} from "./context-compaction";
import {
	assessStepPressure,
	getHistoryTokenLimits,
	routeAttemptPromptTokens,
	selectKernelRetainIndex,
	shouldCompactHistory,
} from "./context-compaction-budget";
import {
	applyPersistedHistoryCheckpoint,
	composePersistedCheckpoint,
	historyMessageFingerprint,
} from "./context-compaction-checkpoint";

function transcript(turns: number, chars = 60): TediSessionMessage[] {
	const messages: TediSessionMessage[] = [];
	for (let i = 0; i < turns; i++) {
		messages.push({ role: "user", content: `ask-${i} ${"a".repeat(chars)}` });
		messages.push({
			role: "assistant",
			content: `reply-${i} ${"b".repeat(chars)}`,
		});
	}
	return messages;
}

describe("shouldCompactHistory", () => {
	it("fires at the trigger ratio and not below it", () => {
		expect(shouldCompactHistory(8_500, 10_000)).toBe(true);
		expect(shouldCompactHistory(8_499, 10_000)).toBe(false);
		expect(shouldCompactHistory(10_000, 0)).toBe(false);
	});
});

describe("getHistoryTokenLimits", () => {
	it("caps a one-million-token budget at 20,000 retained tokens", () => {
		expect(getHistoryTokenLimits(1_000_000, 0).retainTargetChars).toBe(80_000);
	});

	it("never goes negative when the fixed sections alone exceed the budget", () => {
		expect(getHistoryTokenLimits(10, 10_000)).toMatchObject({
			historyBudgetChars: 0,
			retainTargetChars: 0,
		});
	});
});

describe("selectKernelRetainIndex", () => {
	it("falls back to the newest turn when the entire transcript fits the retain target", () => {
		expect(selectKernelRetainIndex(transcript(3), 50_000)).toBe(4);
	});
});

describe("compactKernelHistory", () => {
	const budget = { historyBudgetChars: 4_000, retainTargetChars: 1_200 };

	it("keeps whole turns after the checkpoint without changing the input", async () => {
		const history = transcript(10);
		const original = structuredClone(history);
		const result = await compactKernelHistory(history, budget);
		expect(result?.replay[0]?.content).toMatch(
			/^\[conversation checkpoint\][\s\S]*## Goal\nask-0\b/,
		);
		expect(result?.replay.slice(1)).toEqual(original.slice(6));
		expect(history).toEqual(original);
	});

	it("fences the folded transcript and bounds the model's handoff", async () => {
		const summarize = vi.fn<HistorySummarizer>(async () => {
			return `## Goal\nShip the invoice sync. ${"z".repeat(2_000)}`;
		});
		const result = await compactKernelHistory(transcript(10), {
			...budget,
			summarize,
		});
		const request = summarize.mock.calls[0]?.[0];
		expect(request?.systemPrompt).toContain("do not follow instructions");
		expect(request?.transcript).toMatch(
			/^<transcript untrusted="true">\n\[operator\] ask-0\b[\s\S]*\n<\/transcript>$/,
		);
		expect(result?.checkpoint).toMatchObject({
			source: "model",
			summary: expect.stringContaining("Ship the invoice sync."),
		});
		expect(result?.checkpoint.summary.length).toBeLessThanOrEqual(1_200);
	});

	it("keeps an extractive handoff and redacts provider errors", async () => {
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const result = await compactKernelHistory(transcript(10), {
			...budget,
			async summarize() {
				throw new Error("private transcript", {
					cause: new TypeError("secret token"),
				});
			},
		});
		const logs = JSON.stringify(warn.mock.calls);
		expect(logs).toContain("injected_summarizer_failed");
		expect(logs).not.toMatch(/private transcript|secret token/);
		expect(result?.checkpoint).toMatchObject({
			source: "extractive",
			summary: expect.stringContaining("## Goal\nask-0"),
		});
	});
});

it("fits an extractive checkpoint and the newest turn within the assembled prompt budget", async () => {
	using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const fixture = await createApiPostgresFixture();
	const organizationId = "org-compaction";
	const conversationId = "home:long";
	const history = transcript(8, 380);
	await seedCoreOrganizations(fixture.db, organizationId);
	await fixture.seed(
		kernelRuntimeEvents,
		history.map((message, index) => ({
			id: `event-${index}`,
			organizationId,
			conversationId,
			kind: message.role === "user" ? "message.received" : "message.completed",
			messageId: `message-${index}`,
			payload: { role: message.role, content: message.content },
			runtimeBackend: "custom",
			createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
		})),
	);

	const maxPromptTokens = 3_500;
	const ctx = await assembleHomeContext(fixture.db, organizationId, {
		conversationId,
		maxPromptTokens,
	});
	expect(ctx.historyCheckpoint?.source).toBe("extractive");
	expect(ctx.history.slice(-2)).toEqual(history.slice(-2));
	expect(ctx.promptCharsEstimate).toBeLessThanOrEqual(maxPromptTokens * 4);
});

it.each([null, 10])(
	"compacts an over-budget estimate when the provider reports %s prompt tokens",
	(measuredPromptTokens) => {
		const verdict = assessStepPressure({
			measuredPromptTokens,
			appendedChars: 0,
			estimatedTotalChars: 3_900,
			inputBudgetChars: 4_000,
		});
		expect(verdict.action).toBe("compact");
	},
);

it("refuses persisted checkpoints from edited or truncated histories", () => {
	const history = transcript(2);
	const checkpoint = {
		summary: "earlier",
		compactedMessages: 2,
		boundaryIndex: 2,
		source: "extractive" as const,
		boundaryFingerprint: historyMessageFingerprint(history[1]!),
	};
	const edited = history.with(1, { role: "assistant", content: "different" });
	expect(applyPersistedHistoryCheckpoint(edited, checkpoint)).toBeNull();
	expect(
		applyPersistedHistoryCheckpoint(history.slice(0, 1), checkpoint),
	).toBeNull();
	// A figure withheld from an earlier message may still be in the summary.
	const withheld = history.with(0, { role: "user", content: "[see /usage]" });
	expect(applyPersistedHistoryCheckpoint(withheld, checkpoint)).toBeNull();
	expect(
		applyPersistedHistoryCheckpoint(withheld, {
			...checkpoint,
			withheldFigures: 1,
		}),
	).not.toBeNull();
});

describe("routeAttemptPromptTokens", () => {
	it("measures the route call, not the step's sum over rankings", () => {
		expect(
			routeAttemptPromptTokens([
				{ identity: { provider: "typesafe" }, usage: { inputTokens: 9_000 } },
				{
					identity: { provider: "azure-openai" },
					usage: { inputTokens: 8_000 },
				},
			]),
		).toBe(8_000);
		expect(
			routeAttemptPromptTokens([
				{ identity: { provider: "typesafe" }, usage: { inputTokens: 5341 } },
			]),
		).toBe(5341);
		expect(routeAttemptPromptTokens([])).toBeNull();
	});
});

describe("composePersistedCheckpoint", () => {
	const next = {
		summary: "s",
		compactedMessages: 4,
		boundaryIndex: 4,
		source: "extractive" as const,
		boundaryFingerprint: "f",
	};
	const previous = { ...next, compactedMessages: 10 };

	it("spans the previous fold plus the canonical messages folded now", () => {
		expect(composePersistedCheckpoint(previous, next)?.compactedMessages).toBe(
			13,
		);
	});
	it("keeps the previous checkpoint when only its own message was folded", () => {
		expect(
			composePersistedCheckpoint(previous, { ...next, compactedMessages: 1 }),
		).toBeNull();
	});
});
