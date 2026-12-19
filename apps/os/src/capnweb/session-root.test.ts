// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import type { CapnSubscriber } from "./contract";
import { mountCapnChat } from "./mount";
import { CapnRequestError } from "./request-error";
import { CapnChatSession, type CapnSessionEnv } from "./session-root";

const ORIGIN = "https://tedix.os.tedix.dev";
const HOST_TENANT = "T-host-org";
const COOKIE = "DS=abc";

function mockApiService(
	handler: (request: Request) => Response | Promise<Response> = () =>
		Response.json({ json: {} }),
) {
	return { fetch: vi.fn(async (request: Request) => handler(request)) };
}

function makeSession(
	service: NonNullable<CapnSessionEnv["API_SERVICE"]>,
	credentialHeaders: Record<string, string> = { Cookie: COOKIE },
) {
	return new CapnChatSession({
		env: { API_SERVICE: service },
		hostTenantId: HOST_TENANT,
		credentialHeaders,
	});
}

function upgradeRequest(
	origin: string | null = ORIGIN,
	extraHeaders: Record<string, string> = {},
): Request {
	const headers = new Headers({
		Upgrade: "websocket",
		Cookie: COOKIE,
		...extraHeaders,
	});
	if (origin !== null) headers.set("Origin", origin);
	return new Request(`${ORIGIN}/capn`, { headers });
}

it("rejects invalid attention input before forwarding", async () => {
	const service = mockApiService();
	await expect(makeSession(service).readAttention(1e9)).rejects.toBeInstanceOf(
		CapnRequestError,
	);
	expect(service.fetch).not.toHaveBeenCalled();
});

it("surfaces an outcome-unknown enqueue failure without retrying the write", async () => {
	const service = mockApiService(() => {
		throw new Error("socket hang up mid-write");
	});
	const conversation = makeSession(service).openConversation("conv-1");
	await expect(
		conversation.enqueue({ content: "hello" }, "key-1"),
	).rejects.toThrow(/socket hang up/);
	expect(service.fetch).toHaveBeenCalledTimes(1);
});

describe("respondApproval", () => {
	const receiptOnly = {
		runId: "run-1",
		resumeOnly: true,
		approvalEventId: "recorded-event",
		expectedWorkItemVersion: 2,
	};

	it.each([
		{
			name: "legacy decision",
			params: { runId: "run-1", decision: "reject", note: "Operator note" },
			extra: { organizationId: "caller-org" },
		},
		{ name: "receipt-only continuation", params: receiptOnly },
	])("forwards $name under the host tenant", async ({ params, extra }) => {
		const service = mockApiService();
		const conversation = makeSession(service, {
			Cookie: COOKIE,
			"x-tedix-tenant-id": "T-caller",
		}).openConversation("conv-1");
		await Reflect.apply(conversation.respondApproval, conversation, [
			{ ...params, ...extra },
		]);

		expect(service.fetch).toHaveBeenCalledTimes(1);
		const [request] = service.fetch.mock.calls[0]!;
		expect(new URL(request.url).pathname).toBe(
			"/rpc/kernelRuntime/respondApproval",
		);
		expect(request.headers.get("X-Tedix-Tenant-Id")).toBe(HOST_TENANT);
		expect(request.headers.get("Cookie")).toBe(COOKIE);
		expect(await request.json()).toEqual({ json: params });
	});

	it.each([
		["adds a decision", { decision: "approve" }],
		["adds a caller organization", { organizationId: "caller-org" }],
		["omits the receipt", { approvalEventId: undefined }],
		["omits the expected version", { expectedWorkItemVersion: undefined }],
	])("rejects a receipt-only continuation that %s", async (_name, extras) => {
		const service = mockApiService();
		const conversation = makeSession(service).openConversation("conv-1");
		await expect(
			Reflect.apply(conversation.respondApproval, conversation, [
				{ ...receiptOnly, ...extras },
			]),
		).rejects.toBeInstanceOf(CapnRequestError);
		expect(service.fetch).not.toHaveBeenCalled();
	});
});

describe("mountCapnChat", () => {
	it.each([
		{
			name: "foreign host",
			origin: "https://other.os.tedix.dev",
			tenant: HOST_TENANT,
		},
		{
			name: "different scheme",
			origin: "http://tedix.os.tedix.dev",
			tenant: HOST_TENANT,
		},
		{ name: "opaque origin", origin: "null", tenant: HOST_TENANT },
		{ name: "missing origin", origin: null, tenant: HOST_TENANT },
		{ name: "unbound host", origin: ORIGIN, tenant: null },
	])(
		"refuses an upgrade with $name before contacting the API",
		async ({ origin, tenant }) => {
			const service = mockApiService();
			const response = await mountCapnChat(
				upgradeRequest(origin),
				{ API_SERVICE: service },
				tenant,
			);
			expect(response.status).toBe(403);
			expect(service.fetch).not.toHaveBeenCalled();
		},
	);

	it("refuses an upgrade when the API denies the caller access to the host tenant", async () => {
		const service = mockApiService(() => new Response(null, { status: 403 }));
		const response = await mountCapnChat(
			upgradeRequest(`${ORIGIN}:443`, {
				Authorization: "Bearer user-token",
				"CF-Connecting-IP": "203.0.113.7",
				"X-Tedix-Tenant-Id": "T-caller",
				"X-Anything-Else": "nope",
			}),
			{ API_SERVICE: service },
			HOST_TENANT,
		);
		expect(response.status).toBe(403);
		expect(service.fetch).toHaveBeenCalledTimes(1);
		const [request] = service.fetch.mock.calls[0]!;
		expect(request.headers.get("X-Tedix-Tenant-Id")).toBe(HOST_TENANT);
		expect(request.headers.get("Cookie")).toBe(COOKIE);
		expect(request.headers.get("CF-Connecting-IP")).toBe("203.0.113.7");
		expect(request.headers.has("Authorization")).toBe(false);
		expect(request.headers.has("X-Anything-Else")).toBe(false);
	});

	it("refuses an upgrade without an API authority", async () => {
		const response = await mountCapnChat(upgradeRequest(), {}, HOST_TENANT);
		expect(response.status).toBe(503);
	});
});

it.each(["readRunEvents", "readConversationEvents", "readRunSet"])(
	"disposes the subscription when %s denies access",
	async (deniedMethod) => {
		const pending = new Promise<Response>(() => {});
		const service = mockApiService((request) =>
			new URL(request.url).pathname === `/rpc/kernelRuntime/${deniedMethod}`
				? new Response(null, { status: 403 })
				: pending,
		);
		const deliver = vi.fn<CapnSubscriber>();
		const release = vi.fn();
		const subscriber = Object.assign(deliver, {
			dup: (): CapnSubscriber => subscriber,
			[Symbol.dispose]: release,
		});
		const subscription = makeSession(service)
			.openConversation("conv-1")
			.subscribe(subscriber, { runId: "run-1", offset: 0 });
		await expect.poll(() => subscription.isDisposed()).toBe(true);
		expect(release).toHaveBeenCalledTimes(1);
		expect(deliver).not.toHaveBeenCalled();
	},
);
