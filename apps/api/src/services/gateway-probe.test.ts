import { describe, expect, it } from "vite-plus/test";
import { probeGateway } from "./gateway-probe";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

describe("probeGateway", () => {
	it("never echoes the key", async () => {
		const failed = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			model: "m",
			fetchImpl: async (url) =>
				String(url).endsWith("/models")
					? json({}, 404)
					: new Response("bad key sk-secret", { status: 401 }),
		});
		expect(failed.status).toBe("auth_failed");
		expect(failed.call.ok).toBe(false);
		expect(failed.call.error).toContain("401");
		expect(failed.call.error).not.toContain("sk-secret");
	});

	it("refuses a private or local target without calling it", async () => {
		let called = false;
		const result = await probeGateway({
			baseUrl: "https://127.0.0.1/v1",
			apiKey: "k",
			fetchImpl: async () => {
				called = true;
				return json({});
			},
		});
		expect(called).toBe(false);
		expect(result.status).toBe("unreachable");
		expect(result.call.ok).toBe(false);
	});
});
