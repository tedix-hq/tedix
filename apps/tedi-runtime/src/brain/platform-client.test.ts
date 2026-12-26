import { RpcCallError } from "@tedix/api-client/internal";
import { inboundTraceIdFromHeaders } from "@tedix/mcp-shared/trace-context";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as z from "zod";
import { HttpPlatformClient } from "./platform-client";

const apiBaseUrl = "https://api.example.test";
const tediId = "tedi-1";
const organizationId = "org-1";

function serviceClient(fetcher: typeof fetch) {
	return new HttpPlatformClient({
		apiBaseUrl,
		apiAuthMode: "service-binding",
		fetch: fetcher,
		tediId,
		organizationId,
		serviceBindingScopes: ["tedis:read", "tedis:write"],
	});
}

function rpcResponse(json: unknown) {
	return Response.json({ json });
}

function requestPayload(init?: RequestInit): Record<string, unknown> {
	return JSON.parse(String(init?.body)).json;
}

afterEach(() => vi.restoreAllMocks());

it("exchanges the access key once and shares bearer authentication with scoped requests", async () => {
	const expiry = Math.floor(Date.now() / 1000) + 900;
	const claims = btoa(JSON.stringify({ exp: expiry })).replace(/=/g, "");
	const jwt = `eyJhbGciOiJub25lIn0.${claims}.signature`;
	const exchange = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (url) => {
			expect(new URL(String(url)).pathname).toBe("/v1/auth/accesskey/exchange");
			return Response.json({ sessionJwt: jwt });
		});
	const authorization: (string | null)[] = [];
	const client = new HttpPlatformClient({
		apiBaseUrl,
		descopeAccessKey: "ak_test",
		descopeProjectId: "P123",
		tediId,
		fetch: async (_url, init) => {
			authorization.push(new Headers(init?.headers).get("Authorization"));
			return rpcResponse({ entries: [] });
		},
	});
	const scoped = client.forRequest({
		signal: new AbortController().signal,
		traceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	});

	await client.findSkills("first");
	await scoped.findSkills("second");

	expect(exchange).toHaveBeenCalledOnce();
	expect(authorization).toEqual([`Bearer ${jwt}`, `Bearer ${jwt}`]);
});

it("sends tenant identity and scopes over the injected binding without bearer auth", async () => {
	const globalFetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => {
			throw new Error("Service-binding RPC must not use global fetch");
		});
	const bindingFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		expect(headers.get("X-Service-Binding")).toBe("true");
		expect(headers.get("X-Tedix-Org-Id")).toBe(organizationId);
		expect(headers.get("X-Tedix-Tedi-Id")).toBe(tediId);
		expect(headers.get("X-Tedix-Tedi-Scopes")).toBe("tedis:read tedis:write");
		expect(headers.has("Authorization")).toBe(false);
		return rpcResponse({ entries: [] });
	});

	await serviceClient(bindingFetch).findSkills("cron");

	expect(bindingFetch).toHaveBeenCalledOnce();
	expect(globalFetch).not.toHaveBeenCalled();
});

it("passes the recall options without dropping the tedi scope", async () => {
	const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) =>
		rpcResponse({ results: [] }),
	);
	const client = serviceClient(fetcher);
	await client.memorySearch("cobalt", 6);
	await client.memorySearch("cobalt", 6, { recordAccess: false });
	await client.memorySearch("cobalt", 6, { rerank: false });

	const normal = requestPayload(fetcher.mock.calls[0]?.[1]);
	const restricted = requestPayload(fetcher.mock.calls[1]?.[1]);
	expect(normal).toHaveProperty("tediId", tediId);
	expect(normal).not.toHaveProperty("recordAccess");
	expect(normal).not.toHaveProperty("rerank");
	expect(restricted).toEqual({ ...normal, recordAccess: false });
	expect(requestPayload(fetcher.mock.calls[2]?.[1])).toEqual({
		...normal,
		rerank: false,
	});
});

it("attributes memory facts to the tedi unless the fact is org-scoped", async () => {
	const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) =>
		rpcResponse({ factId: "fact-1" }),
	);
	const client = serviceClient(fetcher);
	const fact = {
		summary: "Example fact",
		content: "Example observation",
		factType: "technical",
		confidence: 0.9,
	} as const;

	await client.memoryLearn(fact);
	await client.memoryLearn({ ...fact, memoryScope: "org" });

	const [personal, shared] = fetcher.mock.calls.map(([, init]) =>
		requestPayload(init),
	);
	expect(personal.tediId).toBe(tediId);
	expect(shared.memoryScope).toBe("org");
	expect(shared).not.toHaveProperty("tediId");
});

it.each([
	[
		"skills/getForMcp",
		(client: HttpPlatformClient) => client.getSkillForMcp({ id: "skill-1" }),
	],
	[
		"cognitiveRuntime/getArtifact",
		(client: HttpPlatformClient) =>
			client.getArtifact({ artifactId: "artifact-1" }),
	],
] as const)(
	"keeps the tedi scope on id-addressed %s reads",
	async (path, read) => {
		const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
			expect(String(url)).toBe(`${apiBaseUrl}/rpc/${path}`);
			expect(requestPayload(init).tediId).toBe(tediId);
			return rpcResponse(
				path.startsWith("skills/") ? { entry: null } : { artifact: null },
			);
		});
		await read(serviceClient(fetcher));
		expect(fetcher).toHaveBeenCalledOnce();
	},
);

it("preserves rationale idempotency and a partial outcome on the wire", async () => {
	const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) =>
		rpcResponse({ id: "rationale-1" }),
	);
	await serviceClient(fetcher).createRationaleRecord({
		idempotencyKey: "turn-episode:abc",
		action: "Read schedules",
		rationale: "Run settled",
		runId: "run-1",
		outcomeStatus: "partial",
		outcome: "Business impact not measured",
	});

	expect(requestPayload(fetcher.mock.calls[0]?.[1])).toMatchObject({
		idempotencyKey: "turn-episode:abc",
		runId: "run-1",
		outcomeStatus: "partial",
		outcome: "Business impact not measured",
	});
});

it("isolates a canceled request and its trace from the cached platform client", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const traceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const traces: (string | undefined)[] = [];
	const client = serviceClient(async (_url, init) => {
		traces.push(
			inboundTraceIdFromHeaders(new Headers(init?.headers)) ?? undefined,
		);
		if (traces.length === 1) {
			started.resolve();
			return new Promise<Response>(() => {});
		}
		return rpcResponse({ entries: [] });
	});
	const scoped = client.forRequest({ signal: controller.signal, traceId });
	const pending = scoped.findSkills("first stage");
	await started.promise;

	controller.abort(new Error("learning deadline"));

	await expect(pending).rejects.toThrow();
	await expect(scoped.findSkills("later stage")).rejects.toThrow(
		"learning deadline",
	);
	await client.findSkills("unrelated foreground request");
	expect(traces).toEqual([traceId, expect.stringMatching(/^[a-f0-9-]{36}$/)]);
	expect(traces[1]).not.toBe(traceId);
});

it("aborts the in-flight skill ranking fetch at the caller's deadline", async () => {
	const started = Promise.withResolvers<AbortSignal | null | undefined>();
	const client = serviceClient((_url, init) => {
		started.resolve(init?.signal);
		return new Promise<Response>(() => {});
	});
	const controller = new AbortController();
	const pending = client.rankSkills(
		{ runId: "run-1", query: "q", skillIds: ["a", "b"] },
		controller.signal,
	);
	const fetchSignal = await started.promise;

	controller.abort(new Error("ranking deadline"));

	expect(fetchSignal?.aborted).toBe(true);
	await expect(pending).rejects.toThrow();
});

describe("Work authority", () => {
	const workItemId = "11111111-1111-4111-8111-111111111111";

	function rpcFailure(status: number, code = "SERVICE_UNAVAILABLE") {
		return Response.json(
			{ json: { defined: false, code, message: "Authority lookup failed" } },
			{ status },
		);
	}

	it("retries the same Work read across brief failover and returns fresh authority", async () => {
		const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
			expect(requestPayload(init).id).toBe(workItemId);
			return fetcher.mock.calls.length < 4
				? rpcFailure(503)
				: rpcResponse({ data: [{ id: "current-attempt" }], nextCursor: null });
		});

		const result = await serviceClient(fetcher).listWorkAttempts({
			workItemId,
		});

		expect(result.data[0]?.id).toBe("current-attempt");
		expect(fetcher).toHaveBeenCalledTimes(4);
		expect(new Set(fetcher.mock.calls.map(([, init]) => init?.body)).size).toBe(
			1,
		);
	});

	it.each([
		["listWorkAttempts", 503, 4, "SERVICE_UNAVAILABLE", "listAttempts"],
		["listWorkAttempts", 403, 1, "FORBIDDEN", "listAttempts"],
		["startWorkAttempt", 503, 1, "SERVICE_UNAVAILABLE", "startAttempt"],
	] as const)(
		"maps %s HTTP %i to an RPC error after %i requests",
		async (method, status, calls, code, procedure) => {
			const fetcher = vi.fn(async () => rpcFailure(status, code));
			const result = serviceClient(fetcher)[method]({ workItemId });

			await expect(result).rejects.toBeInstanceOf(RpcCallError);
			await expect(result).rejects.toMatchObject({
				status,
				path: `workItems/${procedure}`,
				detail: expect.stringContaining("Authority lookup failed"),
			});
			expect(fetcher).toHaveBeenCalledTimes(calls);
		},
	);

	const bound = {
		id: workItemId,
		nativeStewardCloseout: {
			homeRunId: "home",
			runId: "child",
			linkedWorkItemId: "linked",
			expectedWorkItemVersion: 2,
		},
	};

	it("binds steward reads to the selected Work and never retries uncertain completion", async () => {
		const replies = new Map([
			[
				"/rpc/workItems/getById",
				() => rpcResponse({ workItem: { id: workItemId }, comments: [] }),
			],
			[
				"/rpc/workItems/listAttempts",
				() => rpcResponse({ data: [{ id: "latest" }, { id: "older" }] }),
			],
			[
				"/rpc/workItems/complete",
				() => new Response("unavailable", { status: 503 }),
			],
		]);
		const seen: string[] = [];
		const client = serviceClient(async (url, init) => {
			const path = new URL(String(url)).pathname;
			seen.push(path);
			expect(requestPayload(init).nativeStewardCloseout).toEqual({
				...bound.nativeStewardCloseout,
				id: workItemId,
			});
			const reply = replies.get(path);
			if (!reply) throw new Error(`Unexpected steward route: ${path}`);
			return reply();
		});

		const inspection = await client.inspectStewardWork(bound);
		expect(inspection.latestAttempt?.id).toBe("latest");
		await expect(client.completeStewardWork(bound)).rejects.toMatchObject({
			status: 503,
			detail: "unavailable",
		});
		expect(seen).toEqual([...replies.keys()]);
	});

	it("fails closed on a legacy API that accepts ordinary completion by id", async () => {
		// Legacy reads also accepted short IDs, but no legacy route read the steward proof.
		const legacyId = z.uuid();
		const legacyReadId = z.union([
			legacyId,
			z.string().regex(/^[a-f\d]{8}(?:[a-f\d-]{0,27})$/i),
		]);
		const completedIds: string[] = [];
		const client = serviceClient(async (url, init) => {
			const path = new URL(String(url)).pathname;
			const schema = path.endsWith("/getById") ? legacyReadId : legacyId;
			const parsed = schema.safeParse(requestPayload(init).id);
			if (!parsed.success)
				return new Response("legacy input rejected", { status: 400 });
			if (path.endsWith("/complete")) completedIds.push(parsed.data);
			return rpcResponse({ id: parsed.data });
		});

		await expect(client.inspectStewardWork(bound)).rejects.toMatchObject({
			status: 400,
		});
		await expect(client.completeStewardWork(bound)).rejects.toMatchObject({
			status: 400,
		});
		expect(completedIds).toEqual([]);
		await client.completeWorkItem(workItemId);
		expect(completedIds).toEqual([workItemId]);
	});
});
