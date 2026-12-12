import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { pickSmallModel, testProviderKey } from "./provider-key-test";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct",
	CF_AI_GATEWAY_TOKEN: "gw-token",
	AI_GATEWAY_LLM_ID: "llm",
};
const SECRET = "sk-secret-value";

const run = (connectionOnly = false) =>
	testProviderKey({
		env,
		organizationId: "org_1",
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
		env,
		organizationId: "org_1",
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
		env,
		organizationId: "org_1",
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
		"https://gateway.ai.cloudflare.com/v1/acct/llm/google-ai-studio/v1beta/models/gemini-3.5-flash-lite:generateContent",
	);
	expect(call.headers.get("x-goog-api-key")).toBe(SECRET);
});
