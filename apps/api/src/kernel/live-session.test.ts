import type { RuntimeVoiceReceipt } from "@tedix/voice/billing";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	LIVE_IDLE_LIMIT_MS,
	LIVE_SILENCE_LIMIT_MS,
	LiveSession,
	type LiveSessionState,
} from "./live-session";

const receipt = (n: number) =>
	({ reservationId: `hold-${n}` }) as RuntimeVoiceReceipt;

/** A provider that keeps one session and answers a close with its last total. */
function setup(options: { holds?: number; confirms?: boolean } = {}) {
	let holds = 1;
	let receive: ((data: string | null) => void) | null = null;
	let gone = false;
	const provider = {
		seconds: 0,
		closes: 0,
		event: (event: Record<string, unknown>) => receive?.(JSON.stringify(event)),
		drop: () => receive?.(null),
		confirms: options.confirms ?? true,
	};
	const charged: Array<{ hold: string | null; seconds?: number }> = [];
	const ended: Array<{ reason: string; seconds: number }> = [];
	const stored: { state: LiveSessionState | null } = { state: null };
	const ports = {
		admit: async () =>
			++holds > (options.holds ?? 99) ? null : receipt(holds),
		finish: async (
			held: RuntimeVoiceReceipt,
			outcome: { usage: { quantity: number } } | { reason: string },
		) => {
			charged.push({
				hold: held.reservationId,
				seconds: "usage" in outcome ? outcome.usage.quantity : undefined,
			});
		},
		open: vi.fn(async () => ({ sessionId: "sess_1", sdp: "v=0 answer" })),
		attach: vi.fn(async () =>
			gone
				? null
				: {
						listen: (next: typeof receive) => void (receive = next),
						close: () => {},
						send: (data: string) => {
							if (JSON.parse(data).type !== "session.close") return;
							provider.closes++;
							if (!provider.confirms) return;
							gone = true;
							provider.event({
								type: "session.closed",
								usage: { seconds: provider.seconds },
							});
						},
					},
		),
		save: async (state: LiveSessionState | null) => {
			stored.state = state && structuredClone(state);
		},
		tell: vi.fn(),
		ended: (reason: string, seconds: number) => ended.push({ reason, seconds }),
		fail: vi.fn(),
		now: Date.now,
	};
	const usage = async (seconds: number) => {
		provider.seconds = seconds;
		provider.event({ type: "session.usage.updated", usage: { seconds } });
		await vi.advanceTimersByTimeAsync(0);
	};
	return {
		live: new LiveSession(ports),
		ports,
		provider,
		charged,
		ended,
		stored,
		usage,
	};
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("live session", () => {
	it("charges every second once across parts and forgets the session", async () => {
		const { live, provider, charged, ended, stored, usage } = setup();
		await expect(live.start(receipt(1), "v=0")).resolves.toEqual({
			sdp: "v=0 answer",
		});
		for (const seconds of [15, 120, 150, 180]) await usage(seconds);
		provider.seconds = 200;
		await live.end("stopped");
		expect(charged).toEqual([
			{ hold: "hold-1", seconds: 120 },
			{ hold: "hold-2", seconds: 60 },
			{ hold: "hold-3", seconds: 20 },
		]);
		expect(ended).toEqual([{ reason: "stopped", seconds: 200 }]);
		expect(stored.state).toBeNull();
	});

	it("closes the session when no more credits can be held", async () => {
		const { live, provider, charged, ended, usage } = setup({ holds: 1 });
		await live.start(receipt(1), "v=0");
		await usage(240);
		await vi.advanceTimersByTimeAsync(0);
		expect(provider.closes).toBe(1);
		expect(charged).toEqual([{ hold: "hold-1", seconds: 240 }]);
		expect(ended).toEqual([{ reason: "credits", seconds: 240 }]);
	});

	it("closes a quiet session, but not while a task runs on the Mac", async () => {
		const { live, provider, ended } = setup();
		const pass = async (ms: number) => {
			await vi.advanceTimersByTimeAsync(ms);
			live.tick();
			await vi.advanceTimersByTimeAsync(0);
		};
		await live.start(receipt(1), "v=0");
		await pass(LIVE_IDLE_LIMIT_MS - 1_000);
		provider.event({ type: "session.input_transcript.delta", delta: "hallo" });
		await pass(LIVE_IDLE_LIMIT_MS - 1_000);
		live.acting();
		await pass(LIVE_IDLE_LIMIT_MS - 1_000);
		expect(ended).toEqual([]);
		await pass(1_000);
		expect(ended[0]?.reason).toBe("idle");
	});

	it("does not let a task keep a session open forever", async () => {
		const { live, ended } = setup();
		await live.start(receipt(1), "v=0");
		for (let passed = 0; passed < LIVE_SILENCE_LIMIT_MS; passed += 60_000) {
			live.acting();
			live.tick();
			await vi.advanceTimersByTimeAsync(60_000);
		}
		expect(ended).toEqual([]);
		live.acting();
		live.tick();
		await vi.advanceTimersByTimeAsync(0);
		expect(ended[0]?.reason).toBe("idle");
	});

	it("gives the Mac nothing when the session cannot be watched", async () => {
		const { live, ports, charged, stored } = setup();
		ports.attach.mockResolvedValue(null);
		await expect(live.start(receipt(1), "v=0")).rejects.toThrow("watched");
		expect(charged).toHaveLength(1);
		expect(stored.state).toBeNull();
	});

	it("closes a session whose person left while it opened", async () => {
		const { live, ports, provider, ended } = setup();
		ports.open.mockImplementationOnce(async () => {
			await live.end("connection_lost");
			return { sessionId: "sess_1", sdp: "v=0 answer" };
		});
		await expect(live.start(receipt(1), "v=0")).rejects.toThrow();
		expect(live.open).toBe(false);
		expect(provider.closes + ports.attach.mock.calls.length).toBeGreaterThan(0);
		expect(ended.at(-1)?.reason).toBe("connection_lost");
	});

	it("releases the hold without opening a session if the person already left", async () => {
		const { live, ports, charged, stored } = setup();
		await live.end("connection_lost");
		await expect(live.start(receipt(1), "v=0")).rejects.toThrow(
			"already ended",
		);
		expect(ports.open).not.toHaveBeenCalled();
		expect(charged).toEqual([{ hold: "hold-1" }]);
		expect(stored.state).toBeNull();
	});

	it("keeps an unconfirmed session and closes it on a later try", async () => {
		const { live, provider, charged, stored, usage } = setup({
			confirms: false,
		});
		await live.start(receipt(1), "v=0");
		await usage(50);
		const failed = expect(live.end("stopped")).rejects.toThrow("confirm");
		await vi.advanceTimersByTimeAsync(5_000);
		await failed;
		expect(stored.state?.sessionId).toBe("sess_1");
		expect(charged).toEqual([]);
		provider.confirms = true;
		await live.tick();
		expect(charged).toEqual([{ hold: "hold-1", seconds: 50 }]);
		expect(stored.state).toBeNull();
	});

	it("recovers a stored session after a restart", async () => {
		const first = setup();
		await first.live.start(receipt(1), "v=0");
		await first.usage(45);
		const second = setup();
		second.provider.seconds = 90;
		await second.live.recover(first.stored.state!);
		expect(second.provider.closes).toBe(1);
		expect(second.charged).toEqual([{ hold: "hold-1", seconds: 90 }]);
	});

	it("watches again after a short break of the control channel", async () => {
		const { live, ports, provider, ended } = setup();
		await live.start(receipt(1), "v=0");
		provider.drop();
		await vi.advanceTimersByTimeAsync(0);
		expect(ports.attach).toHaveBeenCalledTimes(2);
		expect(ended).toEqual([]);
	});
});
