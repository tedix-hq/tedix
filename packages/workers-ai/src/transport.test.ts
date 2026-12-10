import { describe, expect, it, vi } from "vite-plus/test";
import { callWorkersAi, type WorkersAiTransportEnv } from "./transport";

const BINDING_GATEWAY_ENV: WorkersAiTransportEnv = {
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "llm-gw",
	AI_GATEWAY_BINDING_PROVIDERS: "workers-ai",
};

describe("authorization", () => {
	it("propagates an authorizer refusal instead of sending the request", async () => {
		const fetchSpy = vi.fn(async () => Response.json({ choices: [] }));
		await expect(
			callWorkersAi(
				{
					env: {
						...BINDING_GATEWAY_ENV,
						AI: { fetch: fetchSpy } as unknown as Ai,
					},
					authorize: async () => {
						throw new Error("inference entitlement exhausted");
					},
				},
				"@cf/openai/gpt-oss-120b",
				{ messages: [] },
			),
		).rejects.toThrow("inference entitlement exhausted");
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
