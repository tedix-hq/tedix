// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { handleWidgetMcp, handleWidgetResource } from "./proxy";

interface UpstreamCall {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

interface MockUpstreamOptions {
	/** Advertise the 2026-07-28 stateless protocol (default true). */
	modern?: boolean;
	/** Response for the actual method call. */
	result?: unknown;
	/** Frame the method response as SSE instead of plain JSON. */
	sse?: boolean;
	/** Fail protocol discovery with this HTTP status. */
	discoverStatus?: number;
	/** Fail the method request with this HTTP status. */
	callStatus?: number;
}

/**
 * Mocks the modern stateless cycle: discovery followed by the configured call.
 * Records every upstream request for assertions.
 */
function mockUpstream(options: MockUpstreamOptions = {}): UpstreamCall[] {
	const calls: UpstreamCall[] = [];
	vi.stubGlobal(
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers: Record<string, string> = {};
			new Headers(init?.headers).forEach((value, key) => {
				headers[key] = value;
			});
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			calls.push({ url: String(input), headers, body });

			if (body.method === "server/discover") {
				if (options.discoverStatus) {
					return new Response(
						JSON.stringify({ error: { code: -32000, message: "denied" } }),
						{ status: options.discoverStatus },
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							supportedVersions: options.modern === false ? [] : ["2026-07-28"],
						},
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			}

			if (options.callStatus) {
				return new Response(
					JSON.stringify({ error: { code: -32001, message: "no access" } }),
					{ status: options.callStatus },
				);
			}
			const envelope = {
				jsonrpc: "2.0",
				id: body.id,
				result: options.result ?? { ok: true },
			};
			if (options.sse) {
				const frames = [
					"event: message",
					'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
					"",
					"event: message",
					`data: ${JSON.stringify(envelope)}`,
					"",
					"",
				].join("\n");
				return new Response(frames, {
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			return new Response(JSON.stringify(envelope), {
				headers: { "Content-Type": "application/json" },
			});
		},
	);
	return calls;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function mcpRequest(
	body: unknown,
	init: { origin?: string | null; headers?: Record<string, string> } = {},
): [Request, URL] {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...init.headers,
	};
	if (init.origin) headers.Origin = init.origin;
	const request = new Request("https://acme.os.tedix.dev/widgets/mcp", {
		method: "POST",
		headers,
		body: typeof body === "string" ? body : JSON.stringify(body),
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
		expect(errorLog).toHaveBeenCalledWith({
			component: "os.widget.proxy",
			event: "widget.proxy.upstream_failed",
			failure: { name: "Error", cause: { name: "TypeError" } },
			message: "Widget proxy upstream failed",
		});
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
			"private-customer-token",
		);
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain("secret bearer");
		errorLog.mockRestore();
	});

	it("promotes the caller's canonical browser session to MCP bearer auth", async () => {
		const calls = mockUpstream({ result: { contents: [] } });
		const response = await handleWidgetResource(
			...resourceRequest("acme", "ui://widgets/mcp-app/acme/orders.html", {
				Cookie: "theme=dark; DS=browser-session-jwt",
			}),
		);
		expect(response.status).toBe(200);
		expect(calls.map((call) => call.body.method)).toEqual(["resources/read"]);
		for (const call of calls) {
			expect(call.headers.authorization).toBe("Bearer browser-session-jwt");
			expect(call.headers.cookie).toBe("theme=dark; DS=browser-session-jwt");
		}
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
		expect(await response.json()).toEqual({
			error: { message: "This widget is temporarily unavailable. Try again." },
		});
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("forwards only a verified service-binding user projection when supplied", async () => {
		const calls = mockUpstream({ result: { contents: [] } });
		const [request, url] = resourceRequest(
			"acme",
			"ui://widgets/mcp-app/acme/orders.html",
			{ Authorization: "Bearer browser-jwt", Cookie: "DS=browser-jwt" },
		);
		const response = await handleWidgetResource(request, url, undefined, {
			sessionToken: "browser-jwt",
			tenantId: "T-org-1",
		});
		expect(response.status).toBe(200);
		for (const call of calls) {
			expect(call.headers.authorization).toBe("Bearer browser-jwt");
			expect(call.headers.cookie).toBeUndefined();
			expect(call.headers["x-service-binding"]).toBe("true");
			expect(call.headers["x-tedix-browser-bridge"]).toBe("true");
			expect(call.headers["x-tedix-tenant-id"]).toBe("T-org-1");
		}
	});
});

describe("handleWidgetMcp", () => {
	it.each(["tools/list", "sampling/createMessage"])(
		"refuses %s with 403 without touching upstream",
		async (method) => {
			const calls = mockUpstream();
			const response = await handleWidgetMcp(
				...mcpRequest({ app: "acme", method, params: {} }),
			);
			expect(response.status).toBe(403);
			expect(calls).toHaveLength(0);
		},
	);

	it("refuses a mismatched Origin with 403 and accepts the same origin", async () => {
		const calls = mockUpstream();
		const mismatch = await handleWidgetMcp(
			...mcpRequest(
				{ app: "acme", method: "tools/call", params: {} },
				{ origin: "https://evil.example.com" },
			),
		);
		expect(mismatch.status).toBe(403);
		expect(calls).toHaveLength(0);

		const match = await handleWidgetMcp(
			...mcpRequest(
				{ app: "acme", method: "tools/call", params: {} },
				{ origin: "https://acme.os.tedix.dev" },
			),
		);
		expect(match.status).toBe(200);
	});

	it("forwards only the caller's Authorization and Cookie credentials", async () => {
		const calls = mockUpstream();
		const response = await handleWidgetMcp(
			...mcpRequest(
				{ app: "acme", method: "tools/call", params: {} },
				{
					headers: {
						Authorization: "Bearer user-jwt",
						Cookie: "DS=session",
						"X-Tedix-Tenant-Id": "T-evil",
						"X-Service-Binding": "true",
					},
				},
			),
		);
		expect(response.status).toBe(200);
		expect(calls).toHaveLength(2);
		for (const call of calls) {
			expect(call.headers.authorization).toBe("Bearer user-jwt");
			expect(call.headers.cookie).toBe("DS=session");
			// Only caller credentials and proxy-owned HTTP/MCP protocol headers ride
			// along: never a tenant override or service-binding claim.
			const allowed = new Set([
				"authorization",
				"cookie",
				"content-type",
				"accept",
				"mcp-protocol-version",
				"mcp-method",
				"mcp-name",
			]);
			for (const name of Object.keys(call.headers)) {
				expect(allowed.has(name)).toBe(true);
			}
		}
	});
});
