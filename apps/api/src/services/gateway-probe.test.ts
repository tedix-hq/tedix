import { describe, expect, it } from "vite-plus/test";
import { probeGateway } from "./gateway-probe";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

describe("probeGateway", () => {
	it("lists models and runs one call with the bearer key", async () => {
		const seen: Array<{ url: string; auth: string | null }> = [];
		const result = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			fetchImpl: async (url, init) => {
				seen.push({
					url: String(url),
					auth: new Headers(init?.headers).get("authorization"),
				});
				return String(url).endsWith("/models")
					? json({ data: [{ id: "gpt-x" }] })
					: json({ choices: [] });
			},
		});
		expect(result.status).toBe("ok");
		expect(result.models).toEqual(["gpt-x"]);
		expect(result.call).toMatchObject({ ok: true, model: "gpt-x" });
		expect(seen.map((s) => s.url)).toEqual([
			"https://llm.example.com/v1/models",
			"https://llm.example.com/v1/chat/completions",
		]);
		expect(seen.every((s) => s.auth === "Bearer sk-secret")).toBe(true);
	});

	it("asks for a model when the gateway has no list, and never echoes the key", async () => {
		const noList = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			fetchImpl: async () => json({}, 404),
		});
		expect(noList.call.error).toMatch(/Name a model/);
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

	it("reports no models, and an unreachable gateway", async () => {
		const empty = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "k",
			fetchImpl: async () => json({ data: [] }),
		});
		expect(empty.status).toBe("no_models");
		const down = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "k",
			model: "m",
			fetchImpl: async () => {
				throw new Error("connect failed");
			},
		});
		expect(down.status).toBe("unreachable");
	});
});
