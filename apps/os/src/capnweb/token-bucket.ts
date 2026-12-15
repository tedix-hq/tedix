/** Simple continuous-refill token bucket: RATE_LIMIT_CALLS per window. */
export class TokenBucket {
	#tokens: number;
	#lastRefillAt: number;
	readonly #capacity: number;
	readonly #refillPerMs: number;
	readonly #now: () => number;

	constructor(capacity: number, windowMs: number, now: () => number) {
		this.#capacity = capacity;
		this.#tokens = capacity;
		this.#refillPerMs = capacity / windowMs;
		this.#now = now;
		this.#lastRefillAt = now();
	}

	take(): boolean {
		const at = this.#now();
		const elapsed = Math.max(0, at - this.#lastRefillAt);
		this.#tokens = Math.min(
			this.#capacity,
			this.#tokens + elapsed * this.#refillPerMs,
		);
		this.#lastRefillAt = at;
		if (this.#tokens < 1) return false;
		this.#tokens -= 1;
		return true;
	}
}
