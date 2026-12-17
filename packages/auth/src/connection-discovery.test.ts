import { expect, it, vi } from "vite-plus/test";
import { discoverMcpConnectionProvider } from "./connection-discovery.ts";

const input = {
	mcpEndpointUrl: "https://mcp.example.com/mcp",
	name: "Example",
};
const candidate =
	"https://mcp.example.com/.well-known/oauth-protected-resource/mcp";

it("records a timed-out metadata body and moves to the next candidate", async () => {
	vi.useFakeTimers();
	try {
		const cancel = vi.fn();
		const fetchMetadata = vi.fn(async (url: string, _init?: RequestInit) =>
			url === candidate
				? new Response(new ReadableStream<Uint8Array>({ cancel }))
				: new Response(null, { status: 404 }),
		);
		const discovery = discoverMcpConnectionProvider(input, fetchMetadata);
		const failure = expect(discovery).rejects.toThrow(
			`${candidate} -> metadata request timed out`,
		);

		await vi.advanceTimersByTimeAsync(4_999);
		expect(fetchMetadata).toHaveBeenCalledTimes(1);
		const signal = fetchMetadata.mock.calls[0]?.[1]?.signal;
		expect(signal?.aborted).toBe(false);

		await vi.advanceTimersByTimeAsync(1);
		await failure;
		expect(signal?.aborted).toBe(true);
		expect(cancel).toHaveBeenCalledOnce();
		expect(fetchMetadata.mock.calls[1]?.[0]).not.toBe(candidate);
	} finally {
		vi.useRealTimers();
	}
});

it("records an oversized metadata body without waiting for the stream to close", async () => {
	const cancel = vi.fn();
	const oversizedBody = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("{}"));
			controller.enqueue(new TextEncoder().encode(" ".repeat(256 * 1024)));
		},
		cancel,
	});
	const fetchMetadata = vi.fn(async (url: string) =>
		url === candidate
			? new Response(oversizedBody)
			: new Response(null, { status: 404 }),
	);

	await expect(
		discoverMcpConnectionProvider(input, fetchMetadata),
	).rejects.toThrow(`${candidate} -> metadata response is too large`);
	expect(cancel).toHaveBeenCalledOnce();
	expect(fetchMetadata.mock.calls[1]?.[0]).not.toBe(candidate);
});
