import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import type { McpCallOptions } from "./home-client-options";

// MCP sends a saved revision as structured data and as escaped JSON text.
export const OUTPUT_READ_RESPONSE_BYTES = 4 * OS_OUTPUT_CONTENT_MAX_BYTES;

/** One bounded typed call; never shared by unrelated callers or renewed by progress. */
export class NativeCallScope {
	readonly controller = new AbortController();
	readonly signal = this.controller.signal;
	#deadlineAt: number;
	get deadlineAt() {
		return this.#deadlineAt;
	}
	readonly maxBytes: number;
	#budget: { bytes: number };
	#timer: ReturnType<typeof setTimeout>;
	#parent: AbortSignal | undefined;
	#parentAbort: () => void;
	#cancellations = new Set<() => void>();
	constructor(
		options: McpCallOptions,
		timeoutMs: number,
		budget = { bytes: 0 },
	) {
		this.#budget = budget;
		const duration = options.timeoutMs ?? timeoutMs;
		const ceiling = options.maxResponseBytes!;
		const maximum =
			options.responseProfile === "output-read"
				? OUTPUT_READ_RESPONSE_BYTES
				: 4 * 1024 * 1024;
		if (
			!Number.isSafeInteger(ceiling) ||
			ceiling < 1 ||
			ceiling > maximum ||
			!Number.isFinite(duration) ||
			duration <= 0 ||
			(options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt))
		)
			throw new Error("Invalid bounded native call options");
		this.maxBytes = ceiling;
		this.#deadlineAt = Math.min(
			Date.now() + duration,
			options.deadlineAt ?? Infinity,
		);
		this.#parent = options.signal;
		this.#parentAbort = () =>
			this.abort(
				options.signal?.reason ?? new DOMException("Aborted", "AbortError"),
			);
		options.signal?.addEventListener("abort", this.#parentAbort, {
			once: true,
		});
		if (options.signal?.aborted) this.#parentAbort();
		this.#timer = this.#arm();
		try {
			this.guard();
		} catch (error) {
			this.close();
			throw error;
		}
	}
	#arm() {
		return setTimeout(
			() =>
				this.abort(
					new DOMException("Native call deadline elapsed", "TimeoutError"),
				),
			Math.max(0, this.deadlineAt - Date.now()),
		);
	}
	/** The send budget can only shorten the caller's hard deadline. */
	boundSend(deadlineAt: number) {
		this.guard();
		if (!Number.isFinite(deadlineAt)) throw new Error("Invalid send deadline");
		if (deadlineAt >= this.#deadlineAt) return;
		this.#deadlineAt = deadlineAt;
		clearTimeout(this.#timer);
		this.#timer = this.#arm();
		this.guard();
	}
	abort(reason: unknown): void {
		if (this.signal.aborted) return;
		this.controller.abort(reason);
		for (const cancel of [...this.#cancellations]) cancel();
	}
	guard(): void {
		if (Date.now() >= this.deadlineAt)
			this.abort(
				new DOMException("Native call deadline elapsed", "TimeoutError"),
			);
		this.signal.throwIfAborted();
	}
	charge(bytes: number): void {
		this.guard();
		if (
			!Number.isSafeInteger(bytes) ||
			bytes < 0 ||
			bytes > this.maxBytes - this.#budget.bytes
		) {
			this.abort(
				new Error(
					"Native response exceeds call-local byte limit; persistence is unknown",
				),
			);
			this.guard();
		}
		this.#budget.bytes += bytes;
	}
	async wait<T>(operation: Promise<T>): Promise<T> {
		// Observe an already-started owned operation even when the guard is sticky.
		void operation.catch(() => {});
		this.guard();
		let rejectAbort: () => void = () => {};
		const aborted = new Promise<never>((_, reject) => {
			rejectAbort = () => reject(this.signal.reason);
			this.signal.addEventListener("abort", rejectAbort, { once: true });
			if (this.signal.aborted) rejectAbort();
		});
		try {
			const value = await Promise.race([operation, aborted]);
			this.guard();
			return value;
		} finally {
			this.signal.removeEventListener("abort", rejectAbort);
		}
	}
	cancellationScope(): NativeCallScope | undefined {
		if (Date.now() >= this.deadlineAt || this.#budget.bytes >= this.maxBytes)
			return undefined;
		return new NativeCallScope(
			{
				deadlineAt: this.deadlineAt,
				timeoutMs: Math.max(1, this.deadlineAt - Date.now()),
				maxResponseBytes: this.maxBytes,
			},
			Math.max(1, this.deadlineAt - Date.now()),
			this.#budget,
		);
	}
	async receive(fetching: Promise<Response>): Promise<Response> {
		return this.wait(
			fetching.then((response) => {
				if (this.signal.aborted) {
					void response.body?.cancel(this.signal.reason).catch(() => {});
					this.guard();
				}
				return this.wrap(response);
			}),
		);
	}
	wrap(response: Response): Response {
		this.guard();
		if (!response.body) return response;
		const reader = response.body.getReader();
		const utf8 = new TextDecoder("utf-8", { fatal: true });
		let done = false;
		let controller: ReadableStreamDefaultController<Uint8Array>;
		const release = () => {
			this.#cancellations.delete(cancel);
		};
		const cancel = () => {
			if (done) return;
			done = true;
			void reader.cancel(this.signal.reason).catch(() => {});
			controller.error(this.signal.reason);
			release();
		};
		const stream = new ReadableStream<Uint8Array>({
			start: (c) => {
				controller = c;
				this.#cancellations.add(cancel);
				if (this.signal.aborted) cancel();
			},
			pull: async (c) => {
				try {
					const chunk = await this.wait(reader.read());
					if (done) return;
					if (chunk.done) {
						utf8.decode();
						done = true;
						release();
						c.close();
						return;
					}
					this.charge(chunk.value.byteLength);
					utf8.decode(chunk.value, { stream: true });
					c.enqueue(chunk.value);
				} catch (error) {
					if (!done) {
						done = true;
						void reader.cancel(error).catch(() => {});
						release();
						c.error(error);
					}
				}
			},
			cancel: (reason) => {
				done = true;
				release();
				return reader.cancel(reason);
			},
		});
		const bounded = new Response(stream, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
		for (const key of ["url", "redirected", "type"] as const)
			Object.defineProperty(bounded, key, { value: response[key] });
		return bounded;
	}
	close(): void {
		clearTimeout(this.#timer);
		this.#parent?.removeEventListener("abort", this.#parentAbort);
		this.abort(new DOMException("Native call finished", "AbortError"));
	}
}
