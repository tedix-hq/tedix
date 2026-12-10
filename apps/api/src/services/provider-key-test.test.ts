import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { testProviderKey } from "./provider-key-test";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct",
	CF_AI_GATEWAY_TOKEN: "gw-token",
	AI_GATEWAY_LLM_ID: "llm",
};
const SECRET = "sk-secret-value";

const run = () =>
	testProviderKey({
		env,
		organizationId: "org_1",
		apiKey: { vendor: "openai" as const, secretRef: "OPENAI_KEY" },
		secret: SECRET,
	});

afterEach(() => vi.unstubAllGlobals());

describe("testProviderKey", () => {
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
