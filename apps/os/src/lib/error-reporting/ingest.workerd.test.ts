import { expect, it, vi } from "vite-plus/test";
import { createOsClientErrorIngest } from "./ingest";
import { OS_CLIENT_ERROR_PATH } from "./report";

it("rejects a lengthless POST when its UTF-8 bytes cross 32 KiB and cancels the unread tail", async () => {
	const encoder = new TextEncoder();
	const halfLimit = encoder.encode("é".repeat(8_192));
	const chunks = [halfLimit, halfLimit, encoder.encode("é"), halfLimit];
	const cancel = vi.fn();
	const sink = vi.fn();
	let reads = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				controller.enqueue(chunks[reads++]!);
				if (reads === chunks.length) controller.close();
			},
			cancel,
		},
		{ highWaterMark: 0 },
	);
	const request = new Request(`https://os.tedix.dev${OS_CLIENT_ERROR_PATH}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
	expect(request.headers.has("Content-Length")).toBe(false);

	const response = await createOsClientErrorIngest({ sink }).handle(request, {
		tenant: "launcher",
		deployedSha: "test",
	});

	expect(response.status).toBe(413);
	expect(reads).toBe(3);
	expect(cancel).toHaveBeenCalledOnce();
	expect(sink).not.toHaveBeenCalled();
});
