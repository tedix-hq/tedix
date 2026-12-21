// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { handleWidgetMcp, handleWidgetResource } from "./proxy";

interface UpstreamCall {
	method: string;
	headers: Headers;
}

function mockUpstream(): UpstreamCall[] {
	const calls: UpstreamCall[] = [];
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const { id, method } = JSON.parse(String(init.body));
		calls.push({ method, headers: new Headers(init.headers) });
		const result =
			method === "server/discover" ? { supportedVersions: ["2026-07-28"] } : {};
		return Response.json({ jsonrpc: "2.0", id, result });
	});
	return calls;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function mcpRequest(
	method: string,
	headers: Record<string, string> = {},
): [Request, URL] {
	const request = new Request("https://acme.os.tedix.dev/widgets/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify({ app: "acme", method, params: {} }),
	});
	return [request, new URL(request.url)];
}

function resourceRequest(
	app: string,
	uri: string,
	headers: Record<string, string> = {},
): [Request, URL] {
	const url = new URL("https://acme.os.tedix.dev/widgets/resource");
	url.searchParams.set("app", app);
	url.searchParams.set("uri", uri);
	return [new Request(url, { headers }), url];
}

describe("handleWidgetResource", () => {
	it("logs only exception types when the upstream transport throws", async () => {
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const [request, url] = resourceRequest(
			"acme",
			"ui://widgets/mcp-app/acme/private-customer-token",
			{ Authorization: "Bearer user-jwt" },
		);
		const response = await handleWidgetResource(request, url, async () => {
			throw new Error("private-customer-token", {
				cause: new TypeError("secret bearer"),
			});
		});
		expect(response.status).toBe(502);
		expect(errorLog).toHaveBeenCalledWith(
			expect.objectContaining({
				failure: { name: "Error", cause: { name: "TypeError" } },
			}),
		);
		const logged = JSON.stringify(errorLog.mock.calls);
		expect(logged).not.toContain("private-customer-token");
		expect(logged).not.toContain("secret bearer");
		expect(logged).not.toContain("user-jwt");
		errorLog.mockRestore();
	});

	it("promotes the caller's canonical browser session to MCP bearer auth", async () => {
		const calls = mockUpstream();
		const response = await handleWidgetResource(
			...resourceRequest("acme", "ui://widgets/mcp-app/acme/orders.html", {
				Cookie: "theme=dark; DS=browser-session-jwt",
			}),
		);
		expect(response.status).toBe(200);
		expect(calls.map((call) => call.method)).toEqual(["resources/read"]);
		expect(calls[0]?.headers.get("authorization")).toBe(
			"Bearer browser-session-jwt",
		);
		expect(calls[0]?.headers.get("cookie")).toBe(
			"theme=dark; DS=browser-session-jwt",
		);
	});

	it("marks only the widget unavailable when upstream stalls after sending headers", async () => {
		vi.useFakeTimers();
		const cancel = vi.fn();
		const [request, url] = resourceRequest("acme", "ui://widgets/orders.html");
		const upstream = vi.fn(
			async () => new Response(new ReadableStream({ cancel })),
		);
		const pending = handleWidgetResource(request, url, upstream);
		await vi.advanceTimersByTimeAsync(6_000);
		const response = await pending;
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(response.status).toBe(503);
		expect((await response.json()).error.message).toEqual(expect.any(String));
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("forwards only a verified service-binding user projection when supplied", async () => {
		const calls = mockUpstream();
		const [request, url] = resourceRequest(
			"acme",
			"ui://widgets/mcp-app/acme/orders.html",
			{ Authorization: "Bearer browser-jwt", Cookie: "DS=browser-jwt" },
		);
		const response = await handleWidgetResource(request, url, undefined, {
			sessionToken: "verified-session",
			tenantId: "T-org-1",
		});
		expect(response.status).toBe(200);
		expect(calls).toHaveLength(1);
		const { headers } = calls[0]!;
		expect(headers.get("authorization")).toBe("Bearer verified-session");
		expect(headers.has("cookie")).toBe(false);
		expect(headers.get("x-service-binding")).toBe("true");
		expect(headers.get("x-tedix-browser-bridge")).toBe("true");
		expect(headers.get("x-tedix-tenant-id")).toBe("T-org-1");
	});
});

describe("handleWidgetMcp", () => {
	it.each(["tools/list", "sampling/createMessage"])(
		"refuses %s with 403 without touching upstream",
		async (method) => {
			const calls = mockUpstream();
			const response = await handleWidgetMcp(...mcpRequest(method));
			expect(response.status).toBe(403);
			expect(calls).toHaveLength(0);
		},
	);

	it("refuses a mismatched Origin before forwarding", async () => {
		const calls = mockUpstream();
		const mismatch = await handleWidgetMcp(
			...mcpRequest("tools/call", { Origin: "https://evil.example.com" }),
		);
		expect(mismatch.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("forwards only the caller's Authorization and Cookie credentials", async () => {
		const calls = mockUpstream();
		const response = await handleWidgetMcp(
			...mcpRequest("tools/call", {
				Authorization: "Bearer user-jwt",
				Cookie: "DS=session",
				"X-Tedix-Tenant-Id": "T-evil",
				"X-Service-Binding": "true",
				"X-Tedix-Browser-Bridge": "true",
				"X-Tedix-Browser-Scopes": "mcp:apps.admin",
			}),
		);
		expect(response.status).toBe(200);
		expect(calls).toHaveLength(2);
		for (const { headers } of calls) {
			expect(headers.get("authorization")).toBe("Bearer user-jwt");
			expect(headers.get("cookie")).toBe("DS=session");
			expect(headers.has("x-tedix-tenant-id")).toBe(false);
			expect(headers.has("x-service-binding")).toBe(false);
			expect(headers.has("x-tedix-browser-bridge")).toBe(false);
			expect(headers.has("x-tedix-browser-scopes")).toBe(false);
		}
	});
});
