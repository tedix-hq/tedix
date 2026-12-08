import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";

/**
 * Self-host stand-in for the Cloudflare rate limit binding. A core Worker's
 * `env.X.limit({ key })` call is served here through a service binding to one
 * entrypoint per namespace. Each key gets its own counter object holding the
 * current fixed window, so the count is shared across every caller.
 */

interface Env {
	COUNTERS: DurableObjectNamespace<RateLimitCounter>;
}

interface Window {
	start: number;
	count: number;
}

export class RateLimitCounter extends DurableObject {
	/** Count one call in the current window; false once the window is full. */
	async hit(limit: number, periodSeconds: number): Promise<boolean> {
		const length = periodSeconds * 1000;
		const start = Math.floor(Date.now() / length) * length;
		const stored = await this.ctx.storage.get<Window>("window");
		const count = stored && stored.start === start ? stored.count : 0;
		if (count >= limit) return false;
		await this.ctx.storage.put("window", { start, count: count + 1 });
		// An idle key leaves nothing behind once its window has passed.
		await this.ctx.storage.setAlarm(start + length);
		return true;
	}

	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}
}

export function rateLimiterEntrypoint(
	namespace: string,
	limit: number,
	periodSeconds: number,
) {
	return class RateLimiter extends WorkerEntrypoint<Env> {
		async limit(options: { key: string }): Promise<{ success: boolean }> {
			const counter = durableObjectStubByName(
				this.env.COUNTERS,
				this.env,
				`${namespace}:${options.key}`,
			);
			const success = await counter.hit(limit, periodSeconds);
			return { success };
		}
	};
}

export default {
	fetch: () => new Response("rate limiter", { status: 404 }),
};
