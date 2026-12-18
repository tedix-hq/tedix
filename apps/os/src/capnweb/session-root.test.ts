// @vitest-environment node
import { RpcCallError } from "@tedix/api-client/internal";
import { describe, expect, it } from "vite-plus/test";
import type { CapnEventFrame, CapnSubscriber } from "./contract";
import {
	buildCredentialHeaders,
	isSameOriginUpgrade,
	mountCapnChat,
} from "./mount";
import { CapnRequestError } from "./request-error";
import { CapnChatSession, type CapnChatSessionInit } from "./session-root";

type RecordedCall = { path: string; input: unknown; headers: Headers };

function mockApiService(
	handler: (path: string, input: unknown) => unknown | Promise<unknown>,
) {
	const calls: RecordedCall[] = [];
	const service = {
		fetch: async (request: Request): Promise<Response> => {
			const path = new URL(request.url).pathname.replace(/^\/rpc\//, "");
			const body = (await request.json()) as { json?: unknown };
			calls.push({ path, input: body.json, headers: request.headers });
			const result = await handler(path, body.json);
			return Response.json({ json: result });
		},
	};
	return { service, calls };
}

const CREDENTIALS = { Authorization: "Bearer user-token", Cookie: "DS=abc" };

function makeSession(
	service: { fetch(request: Request): Promise<Response> },
	overrides: Partial<CapnChatSessionInit> = {},
): CapnChatSession {
	return new CapnChatSession({
		env: { API_SERVICE: service },
		hostTenantId: "T-host-org",
		credentialHeaders: { ...CREDENTIALS },
		sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
		...overrides,
	});
}

function subscriberStub() {
	const frames: CapnEventFrame[] = [];
	const counters = { disposed: 0 };
	const stub: CapnSubscriber = Object.assign(
		(frame: CapnEventFrame) => {
			frames.push(frame);
		},
		{
			dup(): CapnSubscriber {
				return stub;
			},
			[Symbol.dispose](): void {
				counters.disposed += 1;
			},
		},
	);
	return { stub, frames, counters };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it("rejects invalid attention input with a request error before forwarding", async () => {
	const { service, calls } = mockApiService(() => ({}));
	await expect(makeSession(service).readAttention(1e9)).rejects.toBeInstanceOf(
		CapnRequestError,
	);
	expect(calls).toHaveLength(0);
});

describe("forwarded call headers", () => {
	it("discards a caller-supplied tenant override in favor of the host assertion", async () => {
		const { service, calls } = mockApiService((path) => {
			expect(path).toBe("kernelRuntime/readRunSet");
			return {
				runSet: {
					organizationId: "org-1",
					conversationId: "conv-1",
					activeRunIds: [],
					runs: [],
				},
			};
		});
		const session = makeSession(service, {
			credentialHeaders: { ...CREDENTIALS, "X-Tedix-Tenant-Id": "T-attacker" },
		});
		await session.openConversation("conv-1").snapshot();
		expect(calls).not.toHaveLength(0);
		for (const call of calls) {
			expect(call.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		}
	});
});

describe("enqueue", () => {
	it("never retries: an outcome-unknown transport failure surfaces after exactly one attempt", async () => {
		let attempts = 0;
		const service = {
			fetch: async (): Promise<Response> => {
				attempts += 1;
				throw new Error("socket hang up mid-write");
			},
		};
		const conversation = makeSession(service).openConversation("conv-1");
		await expect(
			conversation.enqueue({ content: "hello" }, "key-1"),
		).rejects.toThrow(/socket hang up/);
		expect(attempts).toBe(1);
	});
});

describe("cancel and respondApproval", () => {
	it.each(["approve", "reject"])(
		"preserves legacy %s input and host tenant binding",
		async (decision) => {
			const { service, calls } = mockApiService(() => ({}));
			const conversation = makeSession(service).openConversation("conv-1");
			await Reflect.apply(conversation.respondApproval, conversation, [
				{
					runId: "run-1",
					decision,
					note: "Operator note",
					organizationId: "caller-org",
				},
			]);
			expect(calls).toHaveLength(1);
			expect(calls[0]?.input).toEqual({
				runId: "run-1",
				decision,
				note: "Operator note",
			});
			expect(calls[0]?.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
			expect(calls[0]?.headers.get("Cookie")).toBe("DS=abc");
		},
	);
	it("forwards receipt-only continuation without adding a decision", async () => {
		const { service, calls } = mockApiService(() => ({}));
		const conversation = makeSession(service).openConversation("conv-1");
		const params = {
			runId: "run-1",
			resumeOnly: true,
			approvalEventId: "recorded-event",
			expectedWorkItemVersion: 2,
		};
		await Reflect.apply(conversation.respondApproval, conversation, [params]);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.path).toBe("kernelRuntime/respondApproval");
		expect(calls[0]?.input).toEqual(params);
		expect(calls[0]?.headers.get("X-Tedix-Tenant-Id")).toBe("T-host-org");
		expect(calls[0]?.headers.get("Cookie")).toBe("DS=abc");
	});
	it.each([
		{ decision: "approve" },
		{ note: "Changed scope" },
		{ edits: {} },
		{ assignmentIds: ["assignment-1"] },
		{ delegateRecommendation: true },
		{ organizationId: "caller-org" },
		{ approvalEventId: undefined },
		{ expectedWorkItemVersion: undefined },
		{ expectedWorkItemVersion: 0 },
	])(
		"refuses invalid receipt-only input before forwarding: %j",
		async (overrides) => {
			const { service, calls } = mockApiService(() => ({}));
			const conversation = makeSession(service).openConversation("conv-1");
			await expect(
				Reflect.apply(conversation.respondApproval, conversation, [
					{
						runId: "run-1",
						resumeOnly: true,
						approvalEventId: "recorded-event",
						expectedWorkItemVersion: 2,
						...overrides,
					},
				]),
			).rejects.toThrow(/Invalid respondApproval params/);
			expect(calls).toHaveLength(0);
		},
	);
});

const ORIGIN = "https://tedix.os.tedix.dev";

function upgradeRequest(headers: Record<string, string> = {}): Request {
	return new Request(`${ORIGIN}/capn`, {
		headers: {
			Upgrade: "websocket",
			Origin: ORIGIN,
			Cookie: "DS=abc",
			...headers,
		},
	});
}

describe("mountCapnChat refusals", () => {
	it("refuses a cross-origin upgrade with 403 before any RPC wiring", async () => {
		const { service, calls } = mockApiService(() => ({}));
		const response = await mountCapnChat(
			upgradeRequest({ Origin: "https://evil.tedix.dev" }),
			{ API_SERVICE: service },
			"T-host-org",
		);
		expect(response.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("refuses an upgrade carrying no Origin at all", async () => {
		const { service } = mockApiService(() => ({}));
		const request = new Request(`${ORIGIN}/capn`, {
			headers: { Upgrade: "websocket", Cookie: "DS=abc" },
		});
		const response = await mountCapnChat(
			request,
			{ API_SERVICE: service },
			"T-host-org",
		);
		expect(response.status).toBe(403);
	});

	it("refuses an upgrade whose host resolves to no tenant, before any RPC", async () => {
		// The HOSTNAME decides the organization on this lane. A host that
		// resolves to no Descope tenant used to fall through with the header
		// simply omitted, and apps/api then bound the session to the CALLER's
		// own default org — a session running in your organization from
		// someone else's hostname.
		const { service, calls } = mockApiService(() => ({}));
		const response = await mountCapnChat(
			upgradeRequest(),
			{ API_SERVICE: service },
			null,
		);
		expect(response.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("refuses 403 when the caller's own credentials cannot read in the host tenant", async () => {
		const { service, calls } = mockApiService((path) => {
			expect(path).toBe("kernelRuntime/listConversations");
			throw new RpcCallError(path, 403, "FORBIDDEN", "Forbidden", undefined);
		});
		const response = await mountCapnChat(
			upgradeRequest(),
			{ API_SERVICE: service },
			"T-host-org",
		);
		expect(response.status).toBe(403);
		expect(await response.text()).toMatch(/do not have access/);
		// One authorization attempt, and no socket.
		expect(calls).toHaveLength(1);
	});

	it("refuses 503 without an API authority rather than opening an unauthorized socket", async () => {
		const response = await mountCapnChat(upgradeRequest(), {}, "T-host-org");
		expect(response.status).toBe(503);
	});
});

describe("mountCapnChat credential handling", () => {
	it("builds credential headers from the caller allowlist only", () => {
		const headers = buildCredentialHeaders(
			new Request(`${ORIGIN}/capn`, {
				headers: {
					Authorization: "Bearer user-token",
					Cookie: "DS=abc",
					"CF-Connecting-IP": "203.0.113.7",
					"X-Tedix-Tenant-Id": "T-attacker",
					"X-Anything-Else": "nope",
				},
			}),
		);
		// CF-Connecting-IP rides along so apps/api's byCredentialOrIp limiter
		// has a key: a service-binding subrequest carries no client IP, and
		// without it every capn-forwarded RPC shares one "unknown" bucket.
		//
		// Authorization is NOT forwarded. apps/api resolves an API key or tedi
		// JWT to that credential's own organization and never reads
		// X-Tedix-Tenant-Id, so forwarding one would let a caller open a
		// session on any tenant's hostname and run it in their own org —
		// inverting the host-binding invariant this lane depends on.
		expect(headers).toEqual({
			Cookie: "DS=abc",
			"CF-Connecting-IP": "203.0.113.7",
		});
		expect(headers.Authorization).toBeUndefined();
	});

	it("treats only the exact same origin as same-origin", () => {
		const cases: Array<[string | null, boolean]> = [
			[ORIGIN, true],
			["https://tedix.os.tedix.dev:443", true],
			["https://other.os.tedix.dev", false],
			["http://tedix.os.tedix.dev", false],
			["null", false],
			["", false],
			[null, false],
		];
		for (const [origin, expected] of cases) {
			const headers: Record<string, string> = { Upgrade: "websocket" };
			if (origin !== null) headers.Origin = origin;
			expect(
				isSameOriginUpgrade(new Request(`${ORIGIN}/capn`, { headers })),
			).toBe(expected);
		}
	});
});

describe("chat access revocation", () => {
	it.each([
		"kernelRuntime/readRunEvents",
		"kernelRuntime/readConversationEvents",
		"kernelRuntime/readRunSet",
	])(
		"stops every delivery immediately when %s denies access",
		async (deniedPath) => {
			let reads = 0;
			const session = makeSession({
				fetch: async (request: Request) => {
					const path = new URL(request.url).pathname.replace(/^\/rpc\//, "");
					if (path !== deniedPath) return new Promise<Response>(() => {});
					reads += 1;
					return Response.json(
						{ json: { code: "FORBIDDEN", message: "Access changed" } },
						{ status: 403 },
					);
				},
			});
			const { stub, frames, counters } = subscriberStub();
			const subscription = session
				.openConversation("conv-1")
				.subscribe(stub, { runId: "run-1", offset: 0 });
			for (let i = 0; i < 30 && !subscription.isDisposed(); i++) await tick();
			expect(subscription.isDisposed()).toBe(true);
			expect(reads).toBe(1);
			expect(counters.disposed).toBe(1);
			expect(frames).toEqual([]);
		},
	);
});
