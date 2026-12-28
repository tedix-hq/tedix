import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ProcessStore } from "./sandbox-process";

vi.mock("cloudflare:workers", () => ({ RpcTarget: class {} }));
vi.mock("@cloudflare/sandbox", () => ({
	SandboxFileError: { is: () => false },
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function fixture(fetch: (request: Request) => Promise<Response>) {
	const probe = vi.fn(fetch);
	const container = { getTcpPort: () => ({ fetch: probe }) };
	const store = new ProcessStore(container as never, {} as never);
	const wait = (timeout: number) => {
		const startedAt = Date.now();
		return store.waitForPort(4321, timeout).then(
			() => ({ ready: true, elapsed: Date.now() - startedAt }),
			(error: Error) => ({
				error: error.message,
				elapsed: Date.now() - startedAt,
			}),
		);
	};
	return { probe, wait };
}

it("ends a stalled probe at the deadline and releases its late response", async () => {
	let respond!: (response: Response) => void;
	// The transport ignores the abort, so the deadline itself must end the wait.
	const { probe, wait } = fixture(
		() => new Promise((resolve) => (respond = resolve)),
	);
	const result = wait(1_000);
	await vi.advanceTimersByTimeAsync(999);
	expect(probe.mock.calls[0]![0].signal.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await expect(result).resolves.toEqual({
		error: "Port 4321 did not become ready within 1000ms",
		elapsed: 1_000,
	});
	expect(probe.mock.calls[0]![0].signal.aborted).toBe(true);

	const cancel = vi.fn();
	respond(new Response(new ReadableStream({ cancel })));
	await vi.advanceTimersByTimeAsync(5_000);
	expect(cancel).toHaveBeenCalledOnce();
	expect(probe).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

it("shortens the last sleep and starts no probe after expiry", async () => {
	const { probe, wait } = fixture(async () => {
		throw new Error("connection refused");
	});
	const result = wait(600);
	await vi.advanceTimersByTimeAsync(5_000);
	await expect(result).resolves.toEqual({
		error: "Port 4321 did not become ready within 600ms",
		elapsed: 600,
	});
	// Probes at 0, 250 and 500 ms.
	expect(probe).toHaveBeenCalledTimes(3);
});

it("succeeds when a refusing, then failing port recovers", async () => {
	const { probe, wait } = fixture(async () => {
		if (probe.mock.calls.length === 1) throw new Error("connection refused");
		return new Response(null, {
			status: probe.mock.calls.length === 2 ? 503 : 404,
		});
	});
	const result = wait(1_000);
	await vi.advanceTimersByTimeAsync(500);
	await expect(result).resolves.toEqual({ ready: true, elapsed: 500 });
	expect(vi.getTimerCount()).toBe(0);
});
