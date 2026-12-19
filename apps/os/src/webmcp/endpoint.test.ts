// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { handleOsPortableCall, handleWebMcpEndpoint } from "./endpoint";

interface UpstreamCall {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/** Mocks the modern stateless cycle: discovery, then the configured call. */
function mockUpstream(result: unknown = { ok: true }): UpstreamCall[] {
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
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: body.id,
						result: { supportedVersions: ["2026-07-28"] },
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
				{ headers: { "Content-Type": "application/json" } },
			);
		},
	);
	return calls;
}

function post(body: unknown, init: RequestInit = {}): [Request, URL] {
	const url = new URL("https://acme.os.tedix.dev/mcp");
	const request = new Request(url, {
		...init,
		method: "POST",
		body: JSON.stringify(body),
		headers: {
			Cookie: "DS=session-jwt",
			"Content-Type": "application/json",
			...init.headers,
		},
	});
	return [request, url];
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("signed OS portable relay", () => {
	const identity = {
		sessionToken: "signed-user",
		tenantId: "org_tedix",
		browserMcpScopes: ["mcp:apps.read"],
	};
	function portable(
		body: unknown,
		referer = "https://tedix.os.tedix.dev/workspaces",
	) {
		const url = new URL(
			"https://tedix.os.tedix.dev/_tedix/webmcp/portable-call",
		);
		return [
			new Request(url, {
				method: "POST",
				headers: {
					Origin: url.origin,
					Referer: referer,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			}),
			url,
		] as const;
	}
	it("verifies route before invoking the exact callable under the human MCP session", async () => {
		const calls = mockUpstream({
			structuredContent: { executionId: "one", result: { data: [] } },
		});
		const authorize = vi.fn(async () => true);
		const [request, url] = portable({
			token: "signed-route",
			routeId: "workspaces",
			callable: "os.list_os_workspaces",
			args: { limit: 2 },
		});
		const response = await handleOsPortableCall(
			request,
			url,
			"tedix",
			identity,
			authorize,
		);
		expect(response.status).toBe(200);
		expect(authorize).toHaveBeenCalledWith({
			token: "signed-route",
			routeId: "workspaces",
			callable: "os.list_os_workspaces",
			args: { limit: 2 },
			origin: url.origin,
			refererPathname: "/workspaces",
		});
		expect(calls.at(-1)?.body).toMatchObject({
			method: "tools/call",
			params: {
				name: "code",
				arguments: {
					code: 'async () => await os.list_os_workspaces({"limit":2})',
				},
			},
		});
	});
	it("refuses a stale page, invalid callable or denied token before MCP", async () => {
		const calls = mockUpstream();
		const deny = vi.fn(async () => false);
		const valid = {
			token: "signed-route",
			routeId: "workspaces",
			callable: "os.list_os_workspaces",
			args: {},
		};
		for (const [request, url] of [
			portable(valid, "https://other.os.tedix.dev/workspaces"),
			portable({ ...valid, callable: "os.list();evil" }),
			portable(valid, "https://tedix.os.tedix.dev/skills"),
		]) {
			const response = await handleOsPortableCall(
				request,
				url,
				"tedix",
				identity,
				deny,
			);
			expect(response.status).toBeGreaterThanOrEqual(400);
		}
		expect(calls).toHaveLength(0);
	});
	it("refuses an oversized call by bytes, and by Content-Length before reading", async () => {
		const authorize = vi.fn(async () => true);
		const valid = {
			token: "signed-route",
			routeId: "workspaces",
			callable: "os.list_os_workspaces",
		};
		// 16,000 two-byte characters: under 32,000 UTF-16 units, over 32,000 bytes.
		const [multibyte, url] = portable({
			...valid,
			args: { q: "é".repeat(16_000) },
		});
		const response = await handleOsPortableCall(
			multibyte,
			url,
			"tedix",
			identity,
			authorize,
		);
		expect(response.status).toBe(413);

		const pull = vi.fn();
		const declared = new Request(url, {
			method: "POST",
			headers: {
				Origin: url.origin,
				Referer: "https://tedix.os.tedix.dev/workspaces",
				"Content-Type": "application/json",
				"Content-Length": "32001",
			},
			body: new ReadableStream({ pull }, { highWaterMark: 0 }),
			duplex: "half",
		} as RequestInit);
		const early = await handleOsPortableCall(
			declared,
			url,
			"tedix",
			identity,
			authorize,
		);
		expect(early.status).toBe(413);
		expect(pull).not.toHaveBeenCalled();
		expect(authorize).not.toHaveBeenCalled();
	});
});

describe("handleWebMcpEndpoint", () => {
	it("cancels a chunked body without Content-Length once it passes 256 KiB", async () => {
		const calls = mockUpstream();
		const chunk = new Uint8Array(64 * 1024).fill(0x20);
		let pulled = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulled >= 1024 * 1024) return controller.close();
				pulled += chunk.byteLength;
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});
		const url = new URL("https://acme.os.tedix.dev/mcp");
		const request = new Request(url, {
			method: "POST",
			body,
			duplex: "half",
			headers: { "Content-Type": "application/json" },
		} as RequestInit);
		expect(request.headers.get("Content-Length")).toBeNull();
		const response = await handleWebMcpEndpoint(request, url, "acme");
		expect(response.status).toBe(413);
		expect(cancelled).toBe(true);
		expect(pulled).toBeLessThan(1024 * 1024);
		expect(calls).toHaveLength(0);
	});

	it("answers initialize locally without an upstream call", async () => {
		const calls = mockUpstream();
		const [request, url] = post({
			jsonrpc: "2.0",
			id: 7,
			method: "initialize",
			params: { protocolVersion: "2025-06-18" },
		});
		const response = await handleWebMcpEndpoint(request, url, "acme");
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			id: number;
			result: { protocolVersion: string; serverInfo: { name: string } };
		};
		expect(body.id).toBe(7);
		expect(body.result.protocolVersion).toBe("2025-06-18");
		expect(body.result.serverInfo.name).toBe("tedix-os-webmcp");
		expect(calls).toHaveLength(0);
	});

	it("relays tools/list to the tenant's unified gateway by default", async () => {
		const calls = mockUpstream({ tools: [{ name: "code" }] });
		const [request, url] = post({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		const response = await handleWebMcpEndpoint(request, url, "acme");
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			id: number;
			result: { tools: Array<{ name: string }> };
		};
		expect(body.id).toBe(1);
		expect(body.result.tools[0]?.name).toBe("code");
		expect(calls[0]?.url).toBe("https://acme-unified.mcp.tedix.dev/mcp");
		// The browser session cookie is promoted to the upstream bearer.
		expect(calls[0]?.headers.authorization).toBe("Bearer session-jwt");
	});

	it("forwards the verified service identity across the binding", async () => {
		const calls = mockUpstream();
		const [request, url] = post({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/list",
		});
		await handleWebMcpEndpoint(request, url, "acme", fetch, {
			sessionToken: "verified-jwt",
			tenantId: "T1",
			browserMcpScopes: ["mcp:apps.read", "mcp:work.read"],
		});
		expect(calls[0]?.headers.authorization).toBe("Bearer verified-jwt");
		expect(calls[0]?.headers["x-service-binding"]).toBe("true");
		expect(calls[0]?.headers["x-tedix-tenant-id"]).toBe("T1");
		expect(calls[0]?.headers["x-tedix-browser-scopes"]).toBe(
			"mcp:apps.read mcp:work.read",
		);
	});

	it("refuses methods outside the relay allowlist", async () => {
		const calls = mockUpstream();
		const [request, url] = post({
			jsonrpc: "2.0",
			id: 4,
			method: "prompts/get",
			params: { name: "x" },
		});
		const response = await handleWebMcpEndpoint(request, url, "acme");
		const body = (await response.json()) as { error: { code: number } };
		expect(body.error.code).toBe(-32601);
		expect(calls).toHaveLength(0);
	});

	it("refuses a cross-origin caller", async () => {
		mockUpstream();
		const [request, url] = post(
			{ jsonrpc: "2.0", id: 5, method: "tools/list" },
			{ headers: { Origin: "https://evil.example" } },
		);
		const response = await handleWebMcpEndpoint(request, url, "acme");
		expect(response.status).toBe(403);
	});

	describe("relay telemetry log line", () => {
		function spyLog() {
			return vi.spyOn(console, "log").mockImplementation(() => {});
		}

		it("omits caller-controlled resource URIs and params from relay logs", async () => {
			const log = spyLog();
			mockUpstream();
			const longUri = "skill://acme/private-customer-token";
			const [request, url] = post({
				jsonrpc: "2.0",
				id: 7,
				method: "skills/get",
				params: { uri: longUri, secretArgument: "hidden" },
			});
			await handleWebMcpEndpoint(request, url, "acme");
			expect(log).toHaveBeenCalledTimes(1);
			const [prefix, line] = log.mock.calls[0] as [
				string,
				Record<string, unknown>,
			];
			expect(prefix).toBe("webmcp.relay");
			expect(line).toEqual({
				method: "skills/get",
				app: "acme-unified",
				outcome: "ok",
				durationMs: expect.any(Number),
				status: 200,
			});
			// A bounded URI can still contain credentials or private content.
			expect(JSON.stringify(line)).not.toContain(longUri);
			expect(JSON.stringify(line)).not.toContain("hidden");
			log.mockRestore();
		});

		it("keeps nested upstream exception content out of durable logs", async () => {
			const failure = new Error("private request URI", {
				cause: new TypeError("secret bearer"),
			});
			vi.stubGlobal("fetch", async () => {
				throw failure;
			});
			const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
			const relayLog = spyLog();
			const [request, url] = post({
				jsonrpc: "2.0",
				id: 9,
				method: "tools/list",
			});
			const response = await handleWebMcpEndpoint(request, url, "acme");
			expect(response.status).toBe(502);
			expect(errorLog).toHaveBeenCalledWith({
				component: "os.webmcp.relay",
				event: "webmcp.endpoint.upstream_failed",
				failure: { name: "Error", cause: { name: "TypeError" } },
				message: "WebMCP endpoint upstream failed",
			});
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
				"private request URI",
			);
			expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
				"secret bearer",
			);
			expect(relayLog).toHaveBeenCalledTimes(1);
			errorLog.mockRestore();
			relayLog.mockRestore();
		});
	});
});
