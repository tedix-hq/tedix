import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { proposeCmsEditorDraft } from "./cms-editor-proposals";
const mocks = vi.hoisted(() => ({ generate: vi.fn(), model: vi.fn() }));
vi.mock("../lib/traced-ai", () => ({
	tracedAi: { generateObject: mocks.generate },
	objectSpanTelemetry: () => ({ functionId: "cms.editor_proposal" }),
}));
vi.mock("../rpc/routers/kernel/llm", () => ({
	configuredKernelModel: mocks.model,
}));
const input = {
	siteId: "11111111-1111-4111-8111-111111111111",
	action: "rewrite" as const,
	draft: {
		collection: "posts",
		entryId: "entry",
		locale: "en",
		baseRevision: "rev",
		invocationId: "invocation-123456",
		fields: {
			title: "Old title",
			content: [
				{
					_type: "block",
					_key: "block1",
					children: [
						{
							_type: "span",
							_key: "span1",
							marks: ["link1"],
							text: "Old body",
						},
					],
					markDefs: [
						{ _key: "link1", _type: "link", href: "https://example.com" },
					],
				},
			],
		},
	},
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.model.mockReturnValue({ model: {} });
	mocks.generate.mockResolvedValue({
		object: {
			segments: [
				{ id: "0", text: "New title" },
				{ id: "1", text: "New body" },
			],
		},
	});
});
describe("bounded CMS editor inference", () => {
	it("runs one tool-free bounded call billed to the owner", async () => {
		await proposeCmsEditorDraft({}, "owner-org", input);
		expect(mocks.model).toHaveBeenCalledWith(
			{},
			undefined,
			expect.objectContaining({
				organizationId: "owner-org",
				source: "cms_editor_proposal",
			}),
		);
		const call = mocks.generate.mock.calls[0]![0];
		expect(call).not.toHaveProperty("tools");
		expect(call.maxRetries).toBe(0);
		expect(call.maxOutputTokens).toBe(4096);
		expect(call.abortSignal).toBeInstanceOf(AbortSignal);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
	});
	it("propagates denied inference without retrying", async () => {
		mocks.generate.mockRejectedValue(
			new Error("Inference blocked by billing policy"),
		);
		await expect(proposeCmsEditorDraft({}, "owner-org", input)).rejects.toThrow(
			"billing policy",
		);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
	});
});
