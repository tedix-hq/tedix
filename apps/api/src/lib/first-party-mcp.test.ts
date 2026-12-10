import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	SdkError,
	SdkErrorCode,
	SdkHttpError,
} from "@modelcontextprotocol/client";
import {
	FirstPartyMcpError,
	type FirstPartyMcpConnection,
	requestFirstPartyMcp,
	withFirstPartyMcp,
} from "./first-party-mcp";

const fixture = vi.hoisted(() => ({
	construct: vi.fn(),
	transport: vi.fn<(url: URL, options: { fetch: typeof fetch }) => void>(),
	connect: vi.fn(),
	request: vi.fn(),
	close: vi.fn(),
}));

// Keep the SDK's real error hierarchy; replace only the connection machinery.
vi.mock("./mcp-client-sdk", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mcp-client-sdk")>()),
	Client: class {
		constructor(...args: unknown[]) {
			fixture.construct(...args);
		}
		connect = fixture.connect;
		request = fixture.request;
		close = fixture.close;
	},
	StreamableHTTPClientTransport: class {
		constructor(url: URL, options: { fetch: typeof fetch }) {
			fixture.transport(url, options);
		}
	},
}));

let connection: FirstPartyMcpConnection;

beforeEach(() => {
	vi.resetAllMocks();
	fixture.connect.mockResolvedValue(undefined);
	fixture.request.mockResolvedValue({ resultType: "complete", tools: [] });
	fixture.close.mockResolvedValue(undefined);
	connection = {
		url: "https://mcp.example.test/mcp",
		clientName: "test-first-party",
		headers: { "X-Tedix-Host": "acme.example.test" },
		fetch: vi.fn().mockRejectedValue(new Error("Unexpected transport request")),
	};
});

describe("first-party request headers", () => {
	it("merges caller headers over SDK headers and invokes fetch without a receiver", async () => {
		const response = new Response(null, { status: 202 });
		connection.fetch = vi.fn(async function (this: unknown, _url, _init) {
			expect(this).toBeUndefined();
			return response;
		});
		await withFirstPartyMcp(connection, async () => {
			const transportFetch = fixture.transport.mock.calls[0][1].fetch;
			const headers = new Headers({
				"X-Tedix-Host": "sdk-value",
				"Mcp-Method": "tools/list",
			});
			await expect(
				transportFetch(new URL(connection.url), {
					method: "POST",
					headers,
					body: "fixture",
				}),
			).resolves.toBe(response);
			expect(headers.get("X-Tedix-Host")).toBe("sdk-value");
		});
		expect(connection.fetch).toHaveBeenCalledOnce();
		const [url, init] = vi.mocked(connection.fetch).mock.calls[0];
		expect(url).toBe(connection.url);
		expect(init.method).toBe("POST");
		expect(init.body).toBe("fixture");
		expect(Object.fromEntries(new Headers(init.headers))).toEqual({
			"mcp-method": "tools/list",
			"x-tedix-host": "acme.example.test",
		});
	});
});

describe("first-party error taxonomy", () => {
	const cases = [
		{
			name: "HTTP with bounded body",
			error: new SdkHttpError(SdkErrorCode.SendFailed, "private SDK detail", {
				status: 503,
				text: "x".repeat(900),
				headers: { private: "hidden" },
			}),
			kind: "http",
			status: 503,
			body: "x".repeat(800),
			message: "MCP host answered HTTP 503",
		},
		{
			name: "HTTP with non-text body",
			error: new SdkHttpError(SdkErrorCode.SendFailed, "HTTP failure", {
				status: 401,
				text: { private: true },
			}),
			kind: "http",
			status: 401,
			message: "MCP host answered HTTP 401",
		},
		{
			name: "other SDK failure",
			error: new SdkError(
				SdkErrorCode.InvalidResult,
				"Invalid result",
				{ private: true },
				{ cause: new Error("Private underlying failure") },
			),
			kind: "invalid_response",
		},
	];

	for (const phase of ["connect", "request"] as const) {
		it.each(cases)(
			`classifies $name during ${phase} with only intended fields`,
			async (entry) => {
				fixture[phase].mockRejectedValueOnce(entry.error);
				const failure = await requestFirstPartyMcp(
					connection,
					"tools/list",
				).catch((error: unknown) => error);
				expect(failure).toBeInstanceOf(FirstPartyMcpError);
				expect(Object.getOwnPropertyNames(failure).sort()).toEqual(
					[
						"stack",
						"message",
						"name",
						"kind",
						"status",
						"body",
						"rpcError",
					].sort(),
				);
				expect({ ...(failure as FirstPartyMcpError) }).toEqual({
					name: "FirstPartyMcpError",
					kind: entry.kind,
					status: "status" in entry ? entry.status : undefined,
					body: "body" in entry ? entry.body : undefined,
					rpcError: undefined,
				});
				expect((failure as Error).message).toBe(
					"message" in entry ? entry.message : entry.error.message,
				);
				expect(fixture.close).toHaveBeenCalledOnce();
			},
		);
	}
});
