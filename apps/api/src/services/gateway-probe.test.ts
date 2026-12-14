import { describe, expect, it, vi } from "vite-plus/test";
import { probeGateway, probeGatewayConnection } from "./gateway-probe";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

it("uses a single authenticated request per scheduled gateway check", async () => {
	const fetchImpl = vi.fn<typeof fetch>(async () =>
		json({ data: [{ id: "m" }] }),
	);
	const input = {
		baseUrl: "https://llm.example.com/v1",
		apiKey: "test-key",
		extraHeaders: { "x-gateway-team": "test-team" },
		fetchImpl,
	};
	expect(await probeGatewayConnection(input)).toBe("ok");
	expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
		"https://llm.example.com/v1/models",
		expect.objectContaining({ method: "GET", redirect: "manual" }),
	);
	expect(
		new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization"),
	).toBe("Bearer test-key");
	expect(
		new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get("x-gateway-team"),
	).toBe("test-team");
	fetchImpl.mockClear().mockResolvedValueOnce(json({}, 401));
	expect(await probeGatewayConnection({ ...input, model: "m" })).toBe("failed");
	expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
		"https://llm.example.com/v1/chat/completions",
		expect.objectContaining({ method: "POST" }),
	);
});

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

	it("sends no chat call the guard refuses and records the usage of one it admits", async () => {
		const chats: string[] = [];
		const fetchImpl = vi.fn<typeof fetch>(async (url) => {
			if (String(url).endsWith("/models")) return json({ data: [{ id: "m" }] });
			chats.push(String(url));
			return json({ usage: { prompt_tokens: 9, completion_tokens: 2 } });
		});
		const record = vi.fn(async () => {});
		const input = {
			baseUrl: "https://llm.example.com/v1",
			apiKey: "k",
			providerId: "gateway/team",
			fetchImpl,
		};
		const refused = await probeGateway({
			...input,
			guard: { admit: async () => "Not a verified EU endpoint", record },
		});
		expect(refused).toMatchObject({ refused: true, call: { ok: false } });
		expect(chats).toEqual([]);
		const admitted = await probeGateway({
			...input,
			guard: { admit: async () => null, record },
		});
		expect(admitted.call).toMatchObject({ ok: true, model: "m" });
		expect(record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				provider: "tenant",
				requestModel: "gateway/team/m",
				providerOrigin: "https://llm.example.com",
			}),
			{ inputTokens: 9, outputTokens: 2 },
		);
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
