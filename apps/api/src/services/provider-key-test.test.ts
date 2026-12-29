import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { pickSmallModel } from "./provider-key-test-models";
import { testProviderKey } from "./provider-key-test";

// No Tedix AI Gateway or platform provider account is configured: a test
// needs only the key under test.
const SECRET = "sk-secret-value";

const run = (connectionOnly = false) =>
	testProviderKey({
		apiKey: { vendor: "openai" as const, secretRef: "OPENAI_KEY" },
		secret: SECRET,
		connectionOnly,
	});

afterEach(() => vi.unstubAllGlobals());

describe("testProviderKey", () => {
	it("uses a single model list request for a scheduled check when available", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ data: [{ id: "gpt-4o-mini" }] }),
		);
		vi.stubGlobal("fetch", fetch);
		expect(await run(true)).toMatchObject({ ok: true, models: [] });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/\/models$/),
			expect.objectContaining({ redirect: "manual" }),
		);
	});

	it("reports a refused key without echoing it", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response(`bad key ${SECRET}`, { status: 401 }),
		);
		const result = await run();
		expect(result).toMatchObject({ ok: false, status: "auth_failed" });
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it("reports an unreachable vendor", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error(`down ${SECRET}`);
		});
		const result = await run();
		expect(result.status).toBe("unreachable");
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});
});

describe("failed key tests", () => {
	const accessKeyId = "TESTKEYID".repeat(2);
	const secretAccessKey = "secretvalue".repeat(3);
	const bedrock = {
		apiKey: { vendor: "aws-bedrock" as const, secretRef: "K" },
		secret: `${accessKeyId}:${secretAccessKey}`,
	};

	it("redacts both key components from an AWS STS refusal", async () => {
		const body = `<Message>Denied ${accessKeyId} and ${secretAccessKey}</Message>`;
		vi.stubGlobal("fetch", async () => new Response(body, { status: 403 }));
		const result = await testProviderKey(bedrock);
		expect(result).toMatchObject({ ok: false, status: "auth_failed" });
		expect(result.error).toContain("Denied");
		expect(JSON.stringify(result)).not.toContain(accessKeyId);
		expect(JSON.stringify(result)).not.toContain(secretAccessKey);
	});

	it("reads only a bounded prefix of an oversize vendor error body", async () => {
		let pulled = 0;
		let cancelled = false;
		const chunk = new TextEncoder().encode("x".repeat(1024));
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});
		vi.stubGlobal(
			"fetch",
			async () => new Response(body, { status: 500, statusText: "Boom" }),
		);
		const result = await run();
		expect(result.status).toBe("unreachable");
		expect(result.error?.length).toBeLessThanOrEqual(300);
		expect(cancelled).toBe(true);
		// Unbounded reading would pull forever; the cap stops it after a few chunks.
		expect(pulled).toBeLessThan(16);
	});

	it("does not follow a redirect from the AWS STS call", async () => {
		const fetch = vi.fn(
			async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://example.com/" },
				}),
		);
		vi.stubGlobal("fetch", fetch);
		const result = await testProviderKey(bedrock);
		expect(result.ok).toBe(false);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			expect.any(URL),
			expect.objectContaining({ redirect: "manual" }),
		);
	});

	it("reports a 429 as rate_limited, not unreachable", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response("slow down", { status: 429 }),
		);
		const result = await run();
		expect(result).toMatchObject({ ok: false, status: "rate_limited" });
		expect(result.error).toContain("slow down");
	});

	it.each([
		[429, { code: "credit_balance_exhausted", message: "No balance." }],
		[429, { code: "project_spend_limit_exceeded", message: "Limit." }],
		[400, { message: "Your credit balance is too low to use the API." }],
	])(
		"tells an empty account (HTTP %i) from too many requests",
		async (http, error) => {
			vi.stubGlobal("fetch", async () =>
				Response.json({ error }, { status: http }),
			);
			const result = await run();
			expect(result).toMatchObject({ ok: false, status: "no_credit" });
			expect(result.error).toContain("no credit left");
		},
	);

	it("shows the vendor's message, not its JSON", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json(
				{ error: { message: "Incorrect API key provided.", param: null } },
				{ status: 401 },
			),
		);
		expect((await run()).error).toMatch(
			/refused this key\..* Its answer: Incorrect API key provided\.$/,
		);
	});

	it("reports the 400 Google sends for a wrong key as a refused key", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json(
				{
					error: {
						message: "API key not valid.",
						details: [{ reason: "API_KEY_INVALID" }],
					},
				},
				{ status: 400 },
			),
		);
		const result = await testProviderKey({
			apiKey: { vendor: "google", secretRef: "K" },
			secret: SECRET,
		});
		expect(result.status).toBe("auth_failed");
		expect(result.error).toContain("refused this key");
	});

	it("names the model a 404 cannot use", async () => {
		vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
		const result = await testProviderKey({
			apiKey: { vendor: "openai", secretRef: "K" },
			secret: SECRET,
			model: "gpt-x",
		});
		expect(result.status).toBe("no_models");
		expect(result.error).toContain("gpt-x");
	});
});

describe("pickSmallModel", () => {
	it("takes the newest Haiku an Anthropic key lists", () => {
		expect(
			pickSmallModel("anthropic", [
				"claude-opus-5-5",
				"claude-sonnet-5-5",
				"claude-haiku-5-5",
				"claude-haiku-4-5",
			]),
		).toBe("claude-haiku-5-5");
	});

	it("takes the newest nano or mini an OpenAI key lists", () => {
		expect(
			pickSmallModel("openai", [
				"gpt-5",
				"gpt-4o-mini",
				"gpt-5-mini",
				"gpt-5-mini-2025-08-07",
				"gpt-4o-mini-tts",
				"text-embedding-3-small",
			]),
		).toBe("gpt-5-mini");
	});
});

it("calls the listed model and reports it", async () => {
	const called: string[] = [];
	vi.stubGlobal(
		"fetch",
		async (url: string | URL | Request, init?: RequestInit) => {
			if (String(url).includes("/models"))
				return Response.json({ data: [{ id: "claude-haiku-5-5" }] });
			called.push(JSON.parse(String(init?.body)).model);
			return Response.json({});
		},
	);
	const result = await testProviderKey({
		apiKey: { vendor: "anthropic", secretRef: "ANTHROPIC_KEY" },
		secret: SECRET,
	});
	expect(called).toEqual(["claude-haiku-5-5"]);
	expect(result).toMatchObject({ ok: true, model: "claude-haiku-5-5" });
});

it("tests a Google key on the cheapest Gemini model it lists for generateContent", async () => {
	const sent: Request[] = [];
	vi.stubGlobal(
		"fetch",
		async (url: string | URL | Request, init?: RequestInit) => {
			const request = new Request(url, init);
			sent.push(request);
			if (request.method === "GET")
				return Response.json({
					models: [
						{
							name: "models/gemini-3.8-flash",
							supportedGenerationMethods: ["generateContent"],
						},
						{
							name: "models/gemini-3.5-flash-lite",
							supportedGenerationMethods: ["generateContent"],
						},
						{
							name: "models/gemini-embedding-2",
							supportedGenerationMethods: ["embedContent"],
						},
					],
				});
			return Response.json({});
		},
	);
	const result = await testProviderKey({
		apiKey: { vendor: "google", secretRef: "PROVIDER_GOOGLE_KEY" },
		secret: SECRET,
	});
	expect(result).toMatchObject({
		ok: true,
		model: "gemini-3.5-flash-lite",
		models: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
	});
	const call = sent.find((request) => request.method === "POST")!;
	expect(call.url).toBe(
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
	);
	expect(call.headers.get("x-goog-api-key")).toBe(SECRET);
});

describe("admission and usage of the test call", () => {
	const azure = {
		vendor: "azure-openai" as const,
		secretRef: "AZURE_KEY",
		endpoint: "https://Contoso-EU.openai.azure.com",
		deployment: "gpt-5-mini",
	};

	it("sends nothing when the guard refuses the destination", async () => {
		const fetch = vi.fn(async () => Response.json({}));
		vi.stubGlobal("fetch", fetch);
		const admit = vi.fn(async () => "Not a verified EU endpoint");
		const record = vi.fn();
		const result = await testProviderKey({
			apiKey: azure,
			secret: SECRET,
			guard: { admit, record },
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			ok: false,
			refused: true,
			error: "Not a verified EU endpoint",
		});
		expect(admit).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "azure-openai",
				providerOrigin: "https://contoso-eu.openai.azure.com",
				providerResource: "contoso-eu",
				deployment: "gpt-5-mini",
				gatewayAccountId: null,
			}),
		);
		expect(record).not.toHaveBeenCalled();
	});

	it("calls the key's own resource and records the usage it paid", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ usage: { prompt_tokens: 12, completion_tokens: 1 } }),
		);
		vi.stubGlobal("fetch", fetch);
		const record = vi.fn(async () => {});
		const result = await testProviderKey({
			apiKey: azure,
			secret: SECRET,
			guard: { admit: async () => null, record },
		});
		expect(result).toMatchObject({ ok: true, model: "gpt-5-mini" });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(
				/^https:\/\/contoso-eu\.openai\.azure\.com\/openai\/deployments\/gpt-5-mini\/chat\/completions\?api-version=.+/,
			),
			expect.objectContaining({ method: "POST" }),
		);
		expect(record).toHaveBeenCalledWith(
			expect.objectContaining({ providerResource: "contoso-eu" }),
			{ inputTokens: 12, outputTokens: 1 },
		);
	});
});
