import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { fetchWidgetHtml } from "./widget";

describe("fetchWidgetHtml", () => {
	let server: Server;
	let baseUrl: string;

	beforeEach(async () => {
		server = createServer((request, response) => {
			if (request.url === "/stalled-body") {
				response.writeHead(200, { "Content-Type": "text/html" });
				response.write("<html>");
			}
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	});

	it.each(["/no-response", "/stalled-body"])(
		"times out and logs the failure for %s",
		async (route) => {
			const received = vi.fn();
			server.once("request", received);
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			const timeout = vi
				.spyOn(AbortSignal, "timeout")
				.mockImplementation(() => realTimeout(250));
			const error = vi.spyOn(console, "error").mockImplementation(() => {});

			await expect(fetchWidgetHtml(baseUrl, route)).rejects.toThrow(
				"Widget fetch failed: request timed out",
			);

			expect(received).toHaveBeenCalledOnce();
			expect(timeout).toHaveBeenCalledWith(5_000);
			expect(error).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "widget.fetch_failed",
					outcome: "unavailable",
					reason: "timeout",
				}),
			);
		},
		2_000,
	);

	it("cancels an in-flight fetch when the caller aborts", async () => {
		const controller = new AbortController();
		server.once("request", () => controller.abort());
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			fetchWidgetHtml(baseUrl, "/no-response", { signal: controller.signal }),
		).rejects.toThrow("Widget fetch failed: request aborted");

		expect(error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "widget.fetch_failed",
				outcome: "unavailable",
				reason: "aborted",
			}),
		);
	});
});
