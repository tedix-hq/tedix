import type { RunnerProviderApiKey } from "@tedix/api-contract/schemas/runner-policy";
import { describe, expect, it, vi } from "vite-plus/test";
import { listProviderKeyModels } from "./provider-key-models";

const key = {
	vendor: "aws-bedrock",
	region: "us-east-1",
} as RunnerProviderApiKey;
const secret = "TESTACCESSKEY0000000001:testsecretvalue0000000000";
const unreadableList = {
	code: "BAD_GATEWAY",
	message: "Tedix could not read the provider's model list.",
};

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
		"babbage-002",
		"davinci-002",
		"gpt-3.5-turbo-instruct",
		"gpt-3.5-turbo-instruct-0914",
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

it.each([true, false])(
	"cancels an oversized page (declared size: %s)",
	async (declared) => {
		const maxBytes = 1024 * 1024;
		const cancel = vi.fn();
		const pull = vi.fn((controller: ReadableStreamDefaultController) => {
			switch (pull.mock.calls.length) {
				case 1:
					controller.enqueue(new Uint8Array(maxBytes));
					break;
				case 2:
					controller.enqueue(new Uint8Array(1));
					break;
				default:
					controller.close();
			}
		});
		const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		const fetchImpl = vi.fn(
			async () =>
				new Response(body, {
					headers: declared ? { "content-length": String(maxBytes + 1) } : {},
				}),
		);

		await expect(
			listProviderKeyModels({
				apiKey: { vendor: "openai" } as RunnerProviderApiKey,
				secret: "test-key",
				fetchImpl,
			}),
		).rejects.toMatchObject(unreadableList);
		expect(pull).toHaveBeenCalledTimes(declared ? 0 : 2);
		expect(cancel).toHaveBeenCalledTimes(1);
	},
);

it.each([
	[429, "The provider is limiting requests right now. Try again shortly."],
	[500, unreadableList.message],
])(
	"cancels the unread body of a %s response and reports it",
	async (status, message) => {
		const cancel = vi.fn();
		const body = new ReadableStream({ cancel }, { highWaterMark: 0 });
		const fetchImpl = vi.fn(async () => new Response(body, { status }));

		await expect(
			listProviderKeyModels({
				apiKey: { vendor: "openai" } as RunnerProviderApiKey,
				secret: "test-key",
				fetchImpl,
			}),
		).rejects.toMatchObject({ code: "BAD_GATEWAY", message });
		expect(cancel).toHaveBeenCalledTimes(1);
	},
);

it.each(["anthropic", "google", "aws-bedrock"] as const)(
	"stops requesting %s model pages at the refresh limit",
	async (vendor) => {
		const fetchImpl = vi.fn(async (href: string) => {
			const cursor = `page-${fetchImpl.mock.calls.length + 1}`;
			switch (vendor) {
				case "anthropic":
					return json({ data: [], has_more: true, last_id: cursor });
				case "google":
					return json({ models: [], nextPageToken: cursor });
				case "aws-bedrock":
					return new URL(href).pathname === "/foundation-models"
						? json({ modelSummaries: [] })
						: json({ inferenceProfileSummaries: [], nextToken: cursor });
			}
		});

		await expect(
			listProviderKeyModels({
				apiKey: { ...key, vendor },
				secret,
				fetchImpl,
			}),
		).rejects.toMatchObject(unreadableList);
		expect(fetchImpl).toHaveBeenCalledTimes(20);
	},
);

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

	it.each([401, 403])(
		"returns foundation models when inference profiles return %s",
		async (status) => {
			const fetchImpl = vi.fn(async (href: string) =>
				new URL(href).pathname === "/foundation-models"
					? json({ modelSummaries: [{ modelId: "amazon.nova-micro-v1:0" }] })
					: new Response("denied", { status }),
			);

			await expect(
				listProviderKeyModels({ apiKey: key, secret, fetchImpl }),
			).resolves.toEqual(["amazon.nova-micro-v1:0"]);
		},
	);

	it("still throws when foundation models are refused", async () => {
		const fetchImpl = vi.fn(
			async () => new Response("denied", { status: 403 }),
		);

		await expect(
			listProviderKeyModels({ apiKey: key, secret, fetchImpl }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message:
				"The provider refused access to its model list. Check the key and its permissions.",
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});
