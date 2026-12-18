import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { invalidateMcpClientCache } from "./mcp-credential-selection";

function makeEnv(
	fetchImpl: (req: Request) => Promise<Response>,
): CloudflareEnv {
	return { MCP_SERVICE: { fetch: fetchImpl } } as unknown as CloudflareEnv;
}

describe("invalidateMcpClientCache", () => {
	afterEach(() => vi.restoreAllMocks());

	it("returns within the deadline when the MCP service hangs", async () => {
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		let signal: AbortSignal | undefined;
		await invalidateMcpClientCache(
			makeEnv((request) => {
				signal = request.signal;
				return new Promise<Response>(() => {});
			}),
			"fictional-server",
			{ timeoutMs: 10 },
		);
		expect(signal?.aborted).toBe(true);
		expect(warning).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ cause: "timeout" }),
		);
	});

	it("logs a failed status and releases the response body", async () => {
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		const response = new Response("boom", { status: 500 });
		await invalidateMcpClientCache(
			makeEnv(async () => response),
			"fictional-server",
		);
		expect(response.bodyUsed).toBe(true);
		expect(warning).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ cause: "http_status", status: 500 }),
		);
	});
});
