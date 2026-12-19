import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ServerContext } from "../server-context";
import { registerCatalogMcpPrompts } from "./catalog-prompts";
import { readUpstreamCatalogResource } from "./catalog-resource-reads";

const agent = {
	env: { ENVIRONMENT: "production" },
	app: {},
	registeredPrompts: new Map(),
	server: { registerPrompt: (_name: string, _c: unknown, h: unknown) => h },
} as unknown as ServerContext;

const resource = {
	uri: "docs://one",
	name: "one",
	sourceAppSlug: "docs",
	catalogMcp: { baseUrl: "https://upstream.example/mcp" },
} as never;

function getPrompt(baseUrl = "https://upstream.example/mcp") {
	let handler!: (args: unknown, ctx: unknown) => Promise<unknown>;
	registerCatalogMcpPrompts({
		...agent,
		catalogPrompts: [{ promptName: "summarize", catalogMcp: { baseUrl } }],
		server: {
			registerPrompt: (_n: string, _c: unknown, h: typeof handler) => {
				handler = h;
				return {};
			},
		},
	} as unknown as ServerContext);
	return (args = {}) => handler(args, undefined);
}

const hangingFetch = (_u: string, init: RequestInit) =>
	new Promise((_, reject) => {
		const signal = init.signal as AbortSignal;
		if (signal.aborted) return reject(signal.reason);
		signal.addEventListener("abort", () => reject(signal.reason));
	});

const stalledBody = (contentType = "application/json") =>
	new Response(
		new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
		{
			headers: { "content-type": contentType },
		},
	);
const hugeBody = (contentType = "application/json") =>
	new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024 * 1024));
			},
		}),
		{ headers: { "content-type": contentType } },
	);

async function reason(promise: Promise<unknown>) {
	const error = await promise.then(
		() => null,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(ProtocolError);
	return (error as ProtocolError).data as { reason: string };
}

describe("upstream catalog reads", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const stubTimeout = () => {
		const real = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(30));
	};

	it("returns resource contents from a single event-stream message", async () => {
		const contents = [{ uri: "docs://one", text: "Upstream contents" }];
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			const { id } = JSON.parse(String(init.body));
			const message = JSON.stringify({
				jsonrpc: "2.0",
				id,
				result: { contents },
			});
			return new Response(`event: message\ndata: ${message}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		});

		await expect(
			readUpstreamCatalogResource(agent, resource, new URL("docs://one")),
		).resolves.toMatchObject({ contents });
	});

	it("returns the final message from an event-stream prompt reply", async () => {
		const result = {
			messages: [
				{ role: "user", content: { type: "text", text: "Summarize" } },
			],
		};
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			const { id } = JSON.parse(String(init.body));
			const response = JSON.stringify({ jsonrpc: "2.0", id, result }, null, 2);
			const data = response
				.split("\n")
				.map((line) => `data: ${line}`)
				.join("\r\n");
			return new Response(
				`data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"prompt","progress":1}}\r\n\r\n${data}\r\n\r\n: closed\r\n\r\n`,
				{ headers: { "content-type": "text/event-stream; charset=utf-8" } },
			);
		});

		await expect(getPrompt()()).resolves.toEqual(result);
	});

	it.each([
		["stalled", stalledBody, "did not answer within"],
		["oversize", hugeBody, "Response too large"],
	])(
		"resources/read with a %s event-stream body enforces the limit",
		async (kind, body, message) => {
			if (kind === "stalled") stubTimeout();
			vi.stubGlobal("fetch", async () => body("text/event-stream"));
			await expect(
				readUpstreamCatalogResource(agent, resource, new URL("docs://one")),
			).rejects.toMatchObject({
				message: expect.stringContaining(message),
				data: { reason: "upstream_resource_read_failed" },
			});
		},
	);

	it("resources/read times out when the upstream never answers", async () => {
		stubTimeout();
		vi.stubGlobal("fetch", hangingFetch);
		const data = await reason(
			readUpstreamCatalogResource(agent, resource, new URL("docs://one")),
		);
		expect(data.reason).toBe("upstream_resource_read_failed");
	});

	it.each([
		["stalled", stalledBody],
		["oversize", hugeBody],
	])("prompts/get with a %s upstream body fails promptly", async (_n, body) => {
		stubTimeout();
		vi.stubGlobal("fetch", async () => body());
		const started = Date.now();
		const data = await reason(getPrompt()() as Promise<unknown>);
		expect(data.reason).toBe("upstream_prompt_get_failed");
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("prompts/get reports a blocked stored endpoint as an internal error", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const getBlockedPrompt = getPrompt("http://upstream.example/mcp");

		await expect(getBlockedPrompt()).rejects.toMatchObject({
			code: ProtocolErrorCode.InternalError,
			data: { reason: "upstream_endpoint_blocked" },
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it("passes the caller's cancellation to the upstream fetch", async () => {
		const controller = new AbortController();
		vi.stubGlobal("fetch", hangingFetch);
		const pending = reason(
			readUpstreamCatalogResource(
				agent,
				resource,
				new URL("docs://one"),
				controller.signal,
			),
		);
		controller.abort();
		expect((await pending).reason).toBe("upstream_resource_read_failed");
	});
});
