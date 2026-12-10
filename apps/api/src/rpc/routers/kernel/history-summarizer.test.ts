import type { LanguageModel } from "ai";
import { describe, expect, it, vi } from "vite-plus/test";

const mockGenerateText = vi.fn();
// Kernel inference goes through the traced AI SDK namespace
// (`src/lib/traced-ai.ts`) — mocking "ai" would leave the wrapper calling the
// real SDK and emit no spans.
vi.mock("../../../lib/traced-ai", () => ({
	tracedAi: {
		generateText: (...args: unknown[]) => mockGenerateText(...args),
	},
}));

const mockKernelModel = vi.fn();
vi.mock("./llm", () => ({
	configuredKernelRouteModel: (...args: unknown[]) => mockKernelModel(...args),
}));

import {
	createKernelHistorySummarizer,
	HISTORY_SUMMARY_FUNCTION_ID,
	HISTORY_SUMMARY_SOURCE,
} from "./history-summarizer";

const FAKE_MODEL = { modelId: "kernel-test" } as unknown as LanguageModel;
const GATEWAY = {
	organizationId: "org-summarize",
	runId: "run-1",
	sessionKey: "home:long",
};

function resetMocks() {
	mockGenerateText.mockReset();
	mockKernelModel.mockReset();
}

describe("createKernelHistorySummarizer", () => {
	it("attributes the call to the compaction surface", async () => {
		resetMocks();
		mockKernelModel.mockReturnValue({
			model: FAKE_MODEL,
			pricingIdentity: null,
			attempts: [],
			forOperation() {
				return this;
			},
		});
		mockGenerateText.mockResolvedValue({ text: "## Goal\nfine" });

		const summarize = await createKernelHistorySummarizer({}, GATEWAY);
		await summarize?.({
			systemPrompt: "SYSTEM",
			transcript: '<transcript untrusted="true"></transcript>',
			messages: [],
			maxChars: 1_200,
		});

		// Cost attribution (AI Gateway metadata, built inside kernelModel) and
		// span attribution must name the same surface.
		expect(mockKernelModel.mock.calls[0]?.[1]).toMatchObject({
			organizationId: "org-summarize",
			source: HISTORY_SUMMARY_SOURCE,
		});
		const call = mockGenerateText.mock.calls[0]?.[0] as {
			model: unknown;
			instructions: string;
			telemetry: { functionId: string };
			runtimeContext: Record<string, string>;
			abortSignal?: AbortSignal;
		};
		expect(call.model).toBe(FAKE_MODEL);
		expect(call.instructions).toBe("SYSTEM");
		expect(call.telemetry.functionId).toBe(HISTORY_SUMMARY_FUNCTION_ID);
		expect(call.runtimeContext).toMatchObject({
			agentId: "home-kernel",
			source: HISTORY_SUMMARY_SOURCE,
			orgId: "org-summarize",
			conversationId: "home:long",
		});
		expect(call.abortSignal).toBeInstanceOf(AbortSignal);
	});

	it("returns null instead of throwing when the model call fails", async () => {
		resetMocks();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mockKernelModel.mockReturnValue({
			model: FAKE_MODEL,
			pricingIdentity: null,
			attempts: [],
			forOperation() {
				return this;
			},
		});
		mockGenerateText.mockRejectedValue(
			new Error("provider response included private transcript", {
				cause: new TypeError("secret bearer token"),
			}),
		);

		const summarize = await createKernelHistorySummarizer({}, GATEWAY);
		await expect(
			summarize?.({
				systemPrompt: "SYSTEM",
				transcript: "t",
				messages: [],
				maxChars: 1_200,
			}),
		).resolves.toBeNull();
		const diagnostic = warn.mock.calls[0]?.[0];
		expect(warn).toHaveBeenCalledTimes(1);
		expect(diagnostic).toEqual({
			component: "kernel.history_compaction",
			event: "model_summarizer_failed",
			exception: { type: "Error", cause: { type: "TypeError" } },
		});
		expect(JSON.stringify(diagnostic)).not.toMatch(
			/provider response|private transcript|secret bearer|org-summarize|home:long/,
		);
		warn.mockRestore();
	});
});
