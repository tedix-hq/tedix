import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	CollabSocketTransport,
	CollabTransportError,
} from "@/lib/collab-socket-transport";

function openSocket() {
	return { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
}

describe("CollabSocketTransport", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("rejects a request whose reply never arrives on an open socket", async () => {
		const transport = new CollabSocketTransport(() => openSocket());
		const request = transport.request({ t: "base" } as never);
		const assertion =
			expect(request).rejects.toBeInstanceOf(CollabTransportError);

		await vi.advanceTimersByTimeAsync(30_000);

		await assertion;
	});

	it("does not reject a request that is answered before the timeout", async () => {
		const transport = new CollabSocketTransport(() => openSocket());
		const request = transport.request({ t: "base" } as never);
		const assertion = expect(request).rejects.toThrow("conflict");

		transport.receive(
			JSON.stringify({ t: "error", id: 1, message: "conflict" }),
		);
		await vi.advanceTimersByTimeAsync(30_000);

		await assertion;
	});
});
