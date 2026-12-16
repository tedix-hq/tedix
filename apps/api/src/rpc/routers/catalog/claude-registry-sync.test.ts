import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ guardedFetch: vi.fn() }));
vi.mock("@tedix/ssrf-guard", () => ({ guardedFetch: mocks.guardedFetch }));

import {
	CLAUDE_REGISTRY_MAX_PAGE_BYTES,
	fetchClaudeRegistry,
} from "./claude-registry-sync";

const ENDPOINT = "https://registry.example.com/v0/servers";

function trackedStream(chunks: Uint8Array[]) {
	const state = { pulled: 0, cancelled: false };
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[state.pulled++];
			if (chunk) controller.enqueue(chunk);
			else controller.close();
		},
		cancel() {
			state.cancelled = true;
		},
	});
	return { body, state };
}

describe("fetchClaudeRegistry", () => {
	beforeEach(() => mocks.guardedFetch.mockReset());

	it("follows cursors across pages", async () => {
		mocks.guardedFetch
			.mockResolvedValueOnce(
				Response.json({ servers: [1], metadata: { nextCursor: "c2" } }),
			)
			.mockResolvedValueOnce(Response.json({ servers: [2] }));
		const result = await fetchClaudeRegistry(ENDPOINT);
		expect(result).toEqual({ servers: [1, 2] });
		expect(
			mocks.guardedFetch.mock.calls[1]?.[0].searchParams.get("cursor"),
		).toBe("c2");
	});

	it("stops reading and names the page when a page exceeds the cap", async () => {
		const chunk = new Uint8Array(1024 * 1024);
		const { body, state } = trackedStream(
			Array.from({ length: 50 }, () => chunk),
		);
		mocks.guardedFetch
			.mockResolvedValueOnce(
				Response.json({ servers: [1], metadata: { nextCursor: "c2" } }),
			)
			.mockResolvedValueOnce(new Response(body));
		const result = await fetchClaudeRegistry(ENDPOINT);
		expect(result.servers).toEqual([]);
		expect(result.error).toContain("page 2");
		expect(result.error).toContain(String(CLAUDE_REGISTRY_MAX_PAGE_BYTES));
		expect(state.cancelled).toBe(true);
		expect(state.pulled).toBeLessThan(10);
	});

	it("rejects an oversized declared content-length without reading the body", async () => {
		const { body, state } = trackedStream([new Uint8Array(10)]);
		mocks.guardedFetch.mockResolvedValueOnce(
			new Response(body, {
				headers: {
					"content-length": String(CLAUDE_REGISTRY_MAX_PAGE_BYTES + 1),
				},
			}),
		);
		const result = await fetchClaudeRegistry(ENDPOINT);
		expect(result.error).toContain("page 1");
		expect(state.cancelled).toBe(true);
	});

	it("cancels the body of a non-OK page", async () => {
		const { body, state } = trackedStream([new Uint8Array(10)]);
		mocks.guardedFetch.mockResolvedValueOnce(
			new Response(body, { status: 503 }),
		);
		const result = await fetchClaudeRegistry(ENDPOINT);
		expect(result.error).toBe("Claude Registry API returned 503 on page 1");
		expect(state.cancelled).toBe(true);
	});
});
