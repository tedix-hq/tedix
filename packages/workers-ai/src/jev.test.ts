import { workersAiKeyExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CLEF_FLASH_MODEL, callJev, type JevClient } from "./jev";

const OWN_ACCOUNT = "0123456789abcdef0123456789abcdef";
const request = {
	model: CLEF_FLASH_MODEL,
	state: "Evidence",
	questions: { relevant: { type: "noul" as const, instructions: "Relevant?" } },
};

afterEach(() => vi.unstubAllGlobals());

describe("Clef decisions on the organization's own key", () => {
	it("sends only the own token, to the account admission named, outside Tedix's gateway", async () => {
		const send = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({
				success: true,
				result: {
					model: "clef-flash",
					usage: { input_tokens: 12, output_tokens: 1 },
					answers: { relevant: { type: "noul", noul: 0.8 } },
				},
			}),
		);
		vi.stubGlobal("fetch", send);
		const client: JevClient = {
			// No Tedix Workers AI token on this deployment.
			env: { AI_GATEWAY_ACCOUNT_ID: "acct-tedix", AI_GATEWAY_LLM_ID: "gw" },
			ownKeyFromProviders: true,
			authorize: async () => ({
				ownKey: {
					execution: workersAiKeyExecutionIdentity({
						account: OWN_ACCOUNT,
						model: CLEF_FLASH_MODEL,
					}),
					executionId: "exec-own",
					organizationId: "org-1",
					applyCredential: (headers) =>
						headers.set("authorization", "Bearer own-token"),
				},
			}),
		};
		const result = await callJev(client, request);
		expect(result.answers.relevant.noul).toBe(0.8);
		const [url, init] = send.mock.calls[0]!;
		expect(url).toBe(
			`https://api.cloudflare.com/client/v4/accounts/${OWN_ACCOUNT}/ai/run/${CLEF_FLASH_MODEL}`,
		);
		const headers = new Headers(init.headers);
		expect(headers.get("authorization")).toBe("Bearer own-token");
		expect(headers.has("cf-aig-gateway-id")).toBe(false);
		expect(init.redirect).toBe("manual");
	});

	it("never sends on Tedix's account without Tedix's token when admission hands out no key", async () => {
		const send = vi.fn();
		vi.stubGlobal("fetch", send);
		await expect(
			callJev(
				{
					env: { AI_GATEWAY_ACCOUNT_ID: "acct-tedix", AI_GATEWAY_LLM_ID: "gw" },
					ownKeyFromProviders: true,
					authorize: async () => ({}),
				},
				request,
			),
		).rejects.toThrow("admission did not hand one out");
		expect(send).not.toHaveBeenCalled();
	});
});
