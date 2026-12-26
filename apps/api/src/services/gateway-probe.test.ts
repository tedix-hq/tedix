import { describe, expect, it, vi } from "vite-plus/test";
import { probeGateway, probeGatewayConnection } from "./gateway-probe";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

function streamedResponse(chunks: string[], status = 200) {
	const encoder = new TextEncoder();
	let index = 0;
	const pull = vi.fn((controller: ReadableStreamDefaultController) => {
		const chunk = chunks[index++];
		if (chunk === undefined) controller.close();
		else controller.enqueue(encoder.encode(chunk));
	});
	const cancel = vi.fn();
	const response = new Response(
		new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
		{ status },
	);
	return { response, pull, cancel };
}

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

it.each([
	["Save and test", probeGateway, { status: "unreachable", models: [] }],
	["scheduled check", probeGatewayConnection, "failed"],
] as const)(
	"rejects an oversized model list during %s",
	async (_, probe, result) => {
		const models = '{"data":[{"id":"m"}]}'.padEnd(1024 * 1024, " ");
		const { response, pull, cancel } = streamedResponse([models, " ", " "]);
		expect(
			await probe({
				baseUrl: "https://llm.example.com/v1",
				apiKey: "test-key",
				extraHeaders: {},
				fetchImpl: async () => response,
			}),
		).toEqual(
			typeof result === "string" ? result : expect.objectContaining(result),
		);
		expect(pull).toHaveBeenCalledTimes(2);
		expect(cancel).toHaveBeenCalledOnce();
	},
);

describe("probeGateway", () => {
	it.each([
		["an HTML page", () => new Response("<html>Gateway home</html>")],
		["a null body", () => json(null)],
		["non-array data", () => json({ data: {} })],
		["an array without usable entries", () => json({ data: [null] })],
	])(
		"gives address guidance when the model list returns %s",
		async (_, response) => {
			const result = await probeGateway({
				baseUrl: "https://llm.example.com/v1",
				apiKey: "test-key",
				fetchImpl: async () => response(),
			});
			expect(result).toMatchObject({
				status: "unreachable",
				models: [],
				modelsError: expect.stringMatching(/address|url/i),
			});
		},
	);

	it("cuts off an oversized chat error and redacts the key", async () => {
		const { response, pull, cancel } = streamedResponse(
			["bad key sk-secret ".padEnd(4096, "x"), "unread"],
			401,
		);
		const failed = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			model: "m",
			fetchImpl: async (url) =>
				String(url).endsWith("/models") ? json({}, 404) : response,
		});
		expect(failed.status).toBe("auth_failed");
		expect(failed.call.ok).toBe(false);
		expect(failed.call.error).toContain("bad key");
		expect(failed.call.error).not.toContain("sk-secret");
		expect(failed.call.error?.length).toBeLessThanOrEqual(300);
		expect(pull).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("reports an HTTP 429 chat call as rate_limited", async () => {
		const limited = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			model: "m",
			fetchImpl: async (url) =>
				String(url).endsWith("/models")
					? json({}, 404)
					: json({ error: "slow down" }, 429),
		});
		expect(limited.status).toBe("rate_limited");
		expect(limited.call.ok).toBe(false);
		expect(limited.call.error).toContain("HTTP 429");
	});

	it("reports an HTTP 429 model list with no model as rate_limited", async () => {
		const limited = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			fetchImpl: async () => json({ error: "slow down" }, 429),
		});
		expect(limited.status).toBe("rate_limited");
		expect(limited.modelsError).toContain("HTTP 429");
	});

	it("cuts off oversized usage responses without failing a successful chat", async () => {
		const { response, pull, cancel } = streamedResponse([
			'{"usage":{"prompt_tokens":9,"completion_tokens":2}}'.padEnd(
				1024 * 1024,
				" ",
			),
			" ",
			"unread",
		]);
		const record = vi.fn();
		const result = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "test-key",
			fetchImpl: async (url) =>
				String(url).endsWith("/models")
					? json({ data: [{ id: "m" }] })
					: response,
			guard: { admit: async () => null, record },
		});
		expect(result.call.ok).toBe(true);
		expect(record).not.toHaveBeenCalled();
		expect(pull).toHaveBeenCalledTimes(2);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it.each([
		["a refusal", 405, "m"],
		["a success", 200, "m"],
		["no named model", 404, undefined],
	] as const)(
		"says a web page is no model gateway on %s, without page code",
		async (_, status, model) => {
			const result = await probeGateway({
				baseUrl: "https://llm.example.com/v1",
				apiKey: "test-key",
				model,
				fetchImpl: async () =>
					new Response("<!doctype html><html></html>", {
						status,
						headers: { "content-type": "text/html; charset=utf-8" },
					}),
			});
			expect(result.call).toMatchObject({
				ok: false,
				error: `The address did not answer like a model gateway (HTTP ${status}). Check the gateway address.`,
			});
		},
	);

	it("never echoes an extra header value", async () => {
		const failed = await probeGateway({
			baseUrl: "https://llm.example.com/v1",
			apiKey: "sk-secret",
			extraHeaders: { "x-gateway-team": "team-secret", "x-empty": "" },
			model: "m",
			fetchImpl: async (url) => {
				if (String(url).endsWith("/models"))
					throw new Error("refused x-gateway-team: team-secret");
				return new Response("bad x-gateway-team: team-secret sk-secret", {
					status: 400,
				});
			},
		});
		for (const error of [failed.modelsError, failed.call.error]) {
			expect(error).toContain("x-gateway-team");
			expect(error).not.toMatch(/team-secret|sk-secret/);
		}
	});

	it("sends no chat call the guard refuses and records the usage of one it admits", async () => {
		const chats: string[] = [];
		const fetchImpl: typeof fetch = async (url) => {
			if (String(url).endsWith("/models"))
				return json({ data: [null, "other", { id: "m" }, { id: 42 }] });
			chats.push(String(url));
			return json({ usage: { prompt_tokens: 9, completion_tokens: 2 } });
		};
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
		expect(admitted.models).toEqual(["m"]);
		expect(admitted.modelsError).toBeUndefined();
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
