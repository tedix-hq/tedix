import { expect, it, vi } from "vite-plus/test";
import { envelope } from "./poppy-door-traffic";

it("skips a non-JSON SSE ping and parses each event once across chunks", async () => {
	const notification = JSON.stringify({ jsonrpc: "2.0", method: "progress" });
	const result = { jsonrpc: "2.0", id: 1, result: { ok: true } };
	const resultData = JSON.stringify(result);
	const encoder = new TextEncoder();
	const response = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode("data: ping\r\n\r"));
				controller.enqueue(encoder.encode(`\ndata: ${notification}\n\n`));
				controller.enqueue(encoder.encode(`data: ${resultData}\n`));
				controller.enqueue(encoder.encode("\n"));
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream; charset=utf-8" } },
	);
	const parse = vi.spyOn(JSON, "parse");
	try {
		expect(await envelope(response)).toEqual(result);
		const payloads = ["ping", notification, resultData];
		const parsedPayloads = parse.mock.calls
			.map(([data]) => data)
			.filter((data) => payloads.includes(data));
		expect(parsedPayloads).toEqual(payloads);
	} finally {
		parse.mockRestore();
	}
});
