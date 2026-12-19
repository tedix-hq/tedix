// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { WidgetServiceIdentity } from "../widgets/proxy";
import { handleOsPortableCall, handleWebMcpEndpoint } from "./endpoint";

function mockUpstream(result: unknown = {}) {
	const calls: {
		url: string;
		headers: Record<string, string>;
		body: unknown;
	}[] = [];
	vi.stubGlobal(
		"fetch",
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			const headers = Object.fromEntries(new Headers(init?.headers));
			calls.push({ url: String(input), headers, body });
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result:
					body.method === "server/discover"
						? { supportedVersions: ["2026-07-28"] }
						: result,
			});
		},
	);
	return calls;
}

function post(url: URL, body: unknown, headers: Record<string, string>) {
	return new Request(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: body instanceof ReadableStream ? body : JSON.stringify(body),
		duplex: "half",
	} as RequestInit);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("signed OS portable relay", () => {
	const url = new URL("https://tedix.os.tedix.dev/_tedix/webmcp/portable-call");
	const identity = {
		sessionToken: "signed-user",
		tenantId: "org_tedix",
		browserMcpScopes: ["mcp:apps.read"],
	};
	const valid = {
		token: "signed-route",
		routeId: "workspaces",
		callable: "os.list_os_workspaces",
		args: { limit: 2 },
	};
	function portable(
		authorize: () => Promise<boolean>,
		body: unknown = valid,
		headers: Record<string, string> = {},
	) {
		const request = post(url, body, {
			Origin: url.origin,
			Referer: `${url.origin}/workspaces`,
			...headers,
		});
		return handleOsPortableCall(request, url, "tedix", identity, authorize);
	}

	it("routes the authorized callable and arguments under the verified session", async () => {
		const calls = mockUpstream();
		const authorize = vi.fn(async () => true);
		expect((await portable(authorize)).status).toBe(200);
		expect(authorize).toHaveBeenCalledWith({
			...valid,
			origin: url.origin,
			refererPathname: "/workspaces",
		});
		expect(calls.at(-1)).toMatchObject({
			headers: { authorization: "Bearer signed-user" },
			body: {
				method: "tools/call",
				params: {
					name: "code",
					arguments: {
						code: 'async () => await os.list_os_workspaces({"limit":2})',
					},
				},
			},
		});
	});

	it("rejects foreign pages and invalid callables locally and honors route denial", async () => {
		const calls = mockUpstream();
		const deny = vi.fn(async () => false);
		const foreign = await portable(deny, valid, {
			Referer: "https://other.os.tedix.dev/workspaces",
		});
		const invalid = await portable(deny, {
			...valid,
			callable: "os.list();evil",
		});
		expect(foreign.status).toBe(403);
		expect(invalid.status).toBe(400);
		expect(deny).not.toHaveBeenCalled();

		const stale = await portable(deny, valid, {
			Referer: `${url.origin}/skills`,
		});
		expect(stale.status).toBe(403);
		expect(deny).toHaveBeenCalledWith(
			expect.objectContaining({ refererPathname: "/skills" }),
		);
		expect(calls).toHaveLength(0);
	});

	it("enforces the byte limit before authorization and skips declared oversized bodies", async () => {
		const authorize = vi.fn(async () => true);
		const multibyte = await portable(authorize, {
			...valid,
			args: { q: "é".repeat(16_000) },
		});
		expect(multibyte.status).toBe(413);

		const pull = vi.fn();
		const stream = new ReadableStream({ pull }, { highWaterMark: 0 });
		const declared = await portable(authorize, stream, {
			"Content-Length": "32001",
		});
		expect(declared.status).toBe(413);
		expect(pull).not.toHaveBeenCalled();
		expect(authorize).not.toHaveBeenCalled();
	});
});

describe("handleWebMcpEndpoint", () => {
	const url = new URL("https://acme.os.tedix.dev/mcp");
	function rpc(
		method: string,
		params?: object,
		headers: Record<string, string> = {},
	) {
		return post(
			url,
			{ jsonrpc: "2.0", id: 7, method, params },
			{ Cookie: "DS=session-jwt", ...headers },
		);
	}
	function relay(request: Request, identity?: WidgetServiceIdentity) {
		return handleWebMcpEndpoint(request, url, "acme", fetch, identity);
	}

	it("cancels an oversized chunked body before consuming the full stream", async () => {
		const calls = mockUpstream();
		const chunk = new Uint8Array(64 * 1024);
		let pulled = 0;
		const cancel = vi.fn();
		const body = new ReadableStream({
			pull(controller) {
				if (pulled >= 1024 * 1024) return controller.close();
				pulled += chunk.byteLength;
				controller.enqueue(chunk);
			},
			cancel,
		});
		const response = await relay(post(url, body, {}));
		expect(response.status).toBe(413);
		expect(cancel).toHaveBeenCalled();
		expect(pulled).toBeLessThan(1024 * 1024);
		expect(calls).toHaveLength(0);
	});

	it("answers legacy initialization locally", async () => {
		const calls = mockUpstream();
		const response = await relay(
			rpc("initialize", { protocolVersion: "2025-06-18" }),
		);
		expect(await response.json()).toMatchObject({
			id: 7,
			result: { protocolVersion: "2025-06-18" },
		});
		expect(calls).toHaveLength(0);
	});

	it("relays tools/list to the tenant gateway with the browser session", async () => {
		const result = { tools: [{ name: "code" }] };
		const calls = mockUpstream(result);
		const response = await relay(rpc("tools/list"));
		expect(await response.json()).toMatchObject({ id: 7, result });
		expect(calls.at(-1)).toMatchObject({
			url: "https://acme-unified.mcp.tedix.dev/mcp",
			headers: { authorization: "Bearer session-jwt" },
			body: { method: "tools/list" },
		});
	});

	it("uses verified binding identity and scopes instead of the cookie", async () => {
		const calls = mockUpstream();
		await relay(rpc("tools/list"), {
			sessionToken: "verified-jwt",
			tenantId: "T1",
			browserMcpScopes: ["mcp:apps.read", "mcp:work.read"],
		});
		expect(calls.at(-1)?.headers).toMatchObject({
			authorization: "Bearer verified-jwt",
			"x-service-binding": "true",
			"x-tedix-tenant-id": "T1",
			"x-tedix-browser-scopes": "mcp:apps.read mcp:work.read",
		});
	});

	it("blocks unsupported methods and cross-origin requests before relay", async () => {
		const calls = mockUpstream();
		const unsupported = await relay(rpc("prompts/get", { name: "x" }));
		expect(await unsupported.json()).toMatchObject({ error: { code: -32601 } });
		const foreign = await relay(
			rpc("tools/list", {}, { Origin: "https://evil.example" }),
		);
		expect(foreign.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("omits resource URIs and caller arguments from relay logs", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		mockUpstream();
		await relay(
			rpc("skills/get", {
				uri: "skill://acme/private-customer-token",
				secretArgument: "hidden",
			}),
		);
		expect(log).toHaveBeenCalledWith(
			"webmcp.relay",
			expect.objectContaining({ method: "skills/get", outcome: "ok" }),
		);
		expect(JSON.stringify(log.mock.calls)).not.toMatch(
			/private-customer-token|hidden/,
		);
	});

	it("keeps nested upstream exception content out of durable logs", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new Error("private request URI", {
				cause: new TypeError("secret bearer"),
			});
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const response = await relay(rpc("tools/list"));
		expect(response.status).toBe(502);
		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({
				failure: { name: "Error", cause: { name: "TypeError" } },
			}),
		);
		expect(log).toHaveBeenCalledWith(
			"webmcp.relay",
			expect.objectContaining({ outcome: "upstream_error" }),
		);
		expect(JSON.stringify([error.mock.calls, log.mock.calls])).not.toMatch(
			/private request URI|secret bearer/,
		);
	});
});
