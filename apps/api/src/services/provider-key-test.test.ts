import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { testProviderKey } from "./provider-key-test";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct",
	CF_AI_GATEWAY_TOKEN: "gw-token",
	AI_GATEWAY_LLM_ID: "llm",
};
const SECRET = "sk-secret-value";
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

const run = (vendor: "openai" | "anthropic" = "openai") =>
	testProviderKey({
		env,
		organizationId: "org_1",
		apiKey: { vendor, secretRef: "OPENAI_KEY" },
		secret: SECRET,
	});

afterEach(() => vi.unstubAllGlobals());

describe("testProviderKey", () => {
	it("calls through the gateway tagged with the organization, then lists models", async () => {
		const seen: Array<{ url: string; meta: string | null }> = [];
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			seen.push({
				url,
				meta: new Headers(init.headers).get("cf-aig-metadata"),
			});
			return url.endsWith("/models")
				? json({ data: [{ id: "gpt-4o-mini" }, { id: "gpt-4o" }] })
				: json({});
		});
		const result = await run();
		expect(result).toMatchObject({
			ok: true,
			status: "ok",
			models: ["gpt-4o-mini", "gpt-4o"],
		});
		expect(seen).toHaveLength(2);
		expect(seen[0]?.url).toContain("gateway.ai.cloudflare.com");
		expect(JSON.parse(seen[0]?.meta ?? "{}").orgId).toBe("org_1");
	});

	it("reports no models when the key lists none", async () => {
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/models") ? json({ data: [] }) : json({}),
		);
		expect((await run()).status).toBe("no_models");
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
