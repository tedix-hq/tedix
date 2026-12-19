import { describe, expect, it } from "vite-plus/test";
import type { AgentRuntimeConformanceHarness } from "./conformance-harness";
import type { AgentEvent } from "./index";

/**
 * A client that buffers every message from the moment it accepts the socket,
 * so a replay sent before the test looks is never lost.
 */
class EventClient {
	private readonly queue: unknown[] = [];
	private waiting: ((message: unknown) => void) | undefined;

	constructor(readonly ws: WebSocket) {
		ws.addEventListener("message", (event) => {
			const message: unknown = JSON.parse(String(event.data));
			if (this.waiting) {
				const resolve = this.waiting;
				this.waiting = undefined;
				resolve(message);
			} else {
				this.queue.push(message);
			}
		});
		ws.accept();
	}

	next(timeoutMs = 2_000): Promise<unknown> {
		const queued = this.queue.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("No WebSocket message arrived")),
				timeoutMs,
			);
			this.waiting = (message) => {
				clearTimeout(timer);
				resolve(message);
			};
		});
	}
}

export function describeEventsConformance(
	harness: AgentRuntimeConformanceHarness,
	fresh: () => string,
): void {
	describe("events", () => {
		it("numbers events, replays after a cursor and reports the head", async () => {
			const seen = await harness.withRuntime(fresh(), async ({ events }) => {
				const first = await events.publish({ type: "a", payload: { n: 1 } });
				const second = await events.publish({ type: "b", payload: "two" });
				return {
					cursors: [first.cursor, second.cursor],
					replay: await events.replay(first.cursor),
					head: await events.head(),
				};
			});
			expect(seen.cursors).toEqual([1, 2]);
			expect(seen.replay).toMatchObject([
				{ cursor: 2, type: "b", payload: "two" },
			]);
			expect(seen.head).toBe(2);
		});

		it("replays missed events to a subscriber, then delivers live ones", async () => {
			const received = await harness.withRuntime(
				fresh(),
				async ({ events }) => {
					await events.publish({ type: "before", payload: 1 });
					const got: AgentEvent[] = [];
					const stop = await events.subscribe((event) => got.push(event), {
						after: 0,
					});
					await events.publish({ type: "live", payload: 2 });
					stop();
					await events.publish({ type: "after-stop", payload: 3 });
					return got.map((e) => e.type);
				},
			);
			expect(received).toEqual(["before", "live"]);
		});

		it("pushes stored and live events to a connected client", async () => {
			const id = fresh();
			await harness.withRuntime(id, ({ events }) =>
				events.publish({ type: "stored", payload: null }),
			);
			const client = new EventClient(await harness.connect(id, 0));
			const stored = await client.next();
			expect(stored).toMatchObject({
				kind: "event",
				cursor: 1,
				type: "stored",
			});
			const connections = await harness.withRuntime(id, async ({ events }) => {
				const count = events.connections();
				await events.publish({ type: "live", payload: { ok: true } });
				return count;
			});
			expect(connections).toBe(1);
			const live = await client.next();
			expect(live).toMatchObject({ kind: "event", cursor: 2, type: "live" });
			client.ws.send(JSON.stringify({ kind: "replay", after: 1 }));
			const replayed = await client.next();
			expect(replayed).toMatchObject({ kind: "event", cursor: 2 });
			client.ws.close();
		});
	});
}
