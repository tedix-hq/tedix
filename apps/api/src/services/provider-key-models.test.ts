import type { RunnerProviderApiKey } from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it, vi } from "vite-plus/test";
import { listProviderKeyModels } from "./provider-key-models";

const key = {
	vendor: "aws-bedrock",
	region: "us-east-1",
} as RunnerProviderApiKey;
const secret = "TESTACCESSKEY0000000001:testsecretvalue0000000000";

function json(body: unknown) {
	return new Response(JSON.stringify(body), {
		headers: { "content-type": "application/json" },
	});
}

it("keeps OpenAI chat models and drops known non-chat families", async () => {
	const chatModels = ["gpt-4o-mini", "o3", "ft:gpt-4.1-mini:example:chat"];
	const nonChatModels = [
		"text-embedding-3-small",
		"whisper-1",
		"dall-e-3",
		"tts-1-hd",
		"gpt-image-1",
		"omni-moderation-latest",
		"gpt-4o-mini-transcribe",
		"gpt-4o-mini-tts",
		"gpt-audio-mini",
		"gpt-realtime",
	];
	const fetchImpl = vi.fn(async () =>
		json({ data: [...chatModels, ...nonChatModels].map((id) => ({ id })) }),
	);

	await expect(
		listProviderKeyModels({
			apiKey: { vendor: "openai" } as RunnerProviderApiKey,
			secret: "test-key",
			fetchImpl,
		}),
	).resolves.toEqual(chatModels);
});

describe("listProviderKeyModels for aws-bedrock", () => {
	it("merges foundation models with inference profiles across nextToken pages", async () => {
		const fetchImpl = vi.fn(async (href: string) => {
			const url = new URL(href);
			if (url.pathname === "/foundation-models")
				return json({
					modelSummaries: [{ modelId: "amazon.nova-micro-v1:0" }],
				});
			if (url.pathname === "/inference-profiles") {
				const token = url.searchParams.get("nextToken");
				if (!token)
					return json({
						inferenceProfileSummaries: [
							{ inferenceProfileId: "us.amazon.nova-micro-v1:0" },
						],
						nextToken: "page-2",
					});
				if (token === "page-2")
					return json({
						inferenceProfileSummaries: [
							{ inferenceProfileId: "us.anthropic.claude-haiku-4-5-v1:0" },
						],
					});
			}
			return new Response("unexpected", { status: 404 });
		});

		const models = await listProviderKeyModels({
			apiKey: key,
			secret,
			fetchImpl,
		});

		expect(models).toEqual([
			"amazon.nova-micro-v1:0",
			"us.amazon.nova-micro-v1:0",
			"us.anthropic.claude-haiku-4-5-v1:0",
		]);
		const requested = fetchImpl.mock.calls.map(([href]) => new URL(href));
		expect(requested.map((url) => url.pathname)).toEqual([
			"/foundation-models",
			"/inference-profiles",
			"/inference-profiles",
		]);
		expect(requested[0]?.searchParams.get("byOutputModality")).toBe("TEXT");
		expect(requested[0]?.searchParams.get("byInferenceType")).toBe("ON_DEMAND");
		expect(requested[2]?.searchParams.get("nextToken")).toBe("page-2");
		expect(requested[1]?.searchParams.has("nextToken")).toBe(false);
	});
});
