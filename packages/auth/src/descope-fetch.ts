/**
 * descopeFetch — a thin, base-url-agnostic wrapper around `fetch` for Descope
 * management / token / AIH calls.
 *
 * Goals (additive, behavior-preserving for callers):
 * - Per-attempt timeout via AbortController (modeled on access-key-exchange.ts).
 * - Bounded retries on transient failures, with a retry-safety policy that
 *   guarantees zero double-execution on mutations.
 * - Never throws on HTTP status. Returns the final Response (ok OR non-ok) with
 *   its body intact by default. Callers may supply a reader to bound error
 *   bodies before parsing. Intermediate (retried) responses are discarded.
 * - Throws only when all attempts fail with a thrown (network/abort) error —
 *   the same failure mode as a bare `fetch` that rejects on a network error.
 *
 * The caller is responsible for building the full URL (resolving its own
 * base-url default). Subsystems use different base-url defaults, so folding a
 * single global default in here would silently change behavior for some callers.
 *
 * Retry-safety policy:
 *
 * | idempotent | 429 | network/abort(timeout) | 5xx |
 * |------------|-----|------------------------|-----|
 * | true       | yes | yes                    | yes |
 * | false      | yes | no                     | no  |
 *
 * Rationale: 429 is returned by Descope's rate limiter BEFORE the mutation
 * executes, so it is always safe to retry. A network error or timeout on a
 * mutation may fire AFTER the server already executed the write, so retrying it
 * risks double-execution. Mutations therefore retry 429 only.
 */

export interface DescopeFetchOptions {
	/** Per-attempt timeout. Default 10_000ms (matches access-key-exchange.ts). */
	timeoutMs?: number;
	/** Number of retries (additional attempts) after the first. Default 2 → up to 3 attempts. */
	retries?: number;
	/** true = safe to retry on network/timeout/5xx (GET-equivalent reads). Default false. */
	idempotent?: boolean;
	/** Injectable fetch for tests. */
	fetch?: typeof fetch;
	/** Prepare a failed response before any deadline buffering or caller reads. */
	readErrorResponse?: (response: Response) => Promise<Response>;
	/**
	 * Absolute time (epoch ms) by which the caller needs an answer. Attempts are
	 * cut to the time left, and a retry whose wait would not leave
	 * {@link MIN_ATTEMPT_MS} before the deadline is skipped: the last response
	 * (a 429 keeps its Retry-After) is returned, or the last error thrown, so the
	 * caller can answer "retry later" instead of being cut off mid-sleep.
	 */
	deadline?: number;
	/**
	 * With a `deadline`: the least time a retry may leave itself, after its
	 * wait, to be worth sending. Default {@link MIN_ATTEMPT_MS}. A caller that
	 * cuts stalled attempts short with `timeoutMs` lowers it so one retry fits.
	 */
	minAttemptMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRIES = 2;
const MAX_BACKOFF_MS = 2_000;
const BASE_BACKOFF_MS = 250;
const MAX_RETRY_AFTER_MS = 10_000;
/** A retry is only worth sending with at least this much time left. */
const MIN_ATTEMPT_MS = 1_000;

function backoffDelayMs(attempt: number): number {
	// Jittered exponential backoff: min(2000, 250 * 2^attempt) + random(0..125)
	const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
	return base + Math.floor(Math.random() * 125);
}

function retryAfterMs(response: Response): number | null {
	const header = response.headers.get("retry-after");
	if (!header) return null;
	// Retry-After may be seconds (delta) or an HTTP-date.
	const seconds = Number(header);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return seconds * 1000;
	}
	const dateMs = Date.parse(header);
	if (Number.isFinite(dateMs)) {
		const delta = dateMs - Date.now();
		return Math.max(0, delta);
	}
	return null;
}

async function sleep(ms: number): Promise<void> {
	if (ms <= 0) return;
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Drain and discard an intermediate (retried) response body to avoid leaks. */
async function discardBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// best-effort; ignore
	}
}

async function prepareResponse(
	response: Response,
	bufferBody: boolean,
	readErrorResponse: DescopeFetchOptions["readErrorResponse"],
): Promise<Response> {
	if (!response.ok && readErrorResponse) return readErrorResponse(response);
	// Keep the deadline active until the body has been read.
	if (bufferBody && response.body)
		return new Response(await response.arrayBuffer(), response);
	return response;
}

/**
 * Fetch with per-attempt timeout + bounded, retry-safe retries.
 *
 * Returns the Response (ok OR final non-ok) — NEVER throws on HTTP status.
 * Throws only when all attempts fail with a thrown (network/abort) error.
 */
export async function descopeFetch(
	url: string,
	init: RequestInit,
	opts?: DescopeFetchOptions,
): Promise<Response> {
	const fetchImpl = opts?.fetch ?? fetch;
	const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const retries = opts?.retries ?? DEFAULT_RETRIES;
	const idempotent = opts?.idempotent ?? false;
	const maxAttempts = retries + 1;
	const deadline = opts?.deadline;
	const readErrorResponse = opts?.readErrorResponse;
	/** Whether waiting `ms` still leaves time for another useful attempt. */
	const minAttemptMs = opts?.minAttemptMs ?? MIN_ATTEMPT_MS;
	const canWait = (ms: number) =>
		deadline === undefined || Date.now() + ms + minAttemptMs <= deadline;

	if (idempotent && deadline !== undefined)
		return hedgedRead(url, init, {
			fetchImpl,
			deadline,
			timeoutMs,
			maxAttempts,
			minAttemptMs,
			readErrorResponse,
		});

	let lastThrown: unknown;

	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		const isLastAttempt = attempt === maxAttempts - 1;
		const remaining =
			deadline === undefined ? Number.POSITIVE_INFINITY : deadline - Date.now();
		if (remaining <= 0) {
			throw new Error("descopeFetch: deadline passed before the request");
		}
		const controller = new AbortController();
		const timeout = setTimeout(
			() => controller.abort(),
			Math.min(timeoutMs, remaining),
		);

		let response: Response;
		try {
			response = await fetchImpl(url, { ...init, signal: controller.signal });
			response = await prepareResponse(
				response,
				deadline !== undefined,
				readErrorResponse,
			);
		} catch (error) {
			// Network error or abort (timeout). Retry only for idempotent calls.
			lastThrown = error;
			const wait = backoffDelayMs(attempt);
			if (idempotent && !isLastAttempt && canWait(wait)) {
				await sleep(wait);
				continue;
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}

		// 429: rate limiter rejects BEFORE execution → safe to retry for both
		// idempotent and non-idempotent (mutation) calls.
		if (response.status === 429 && !isLastAttempt) {
			const wait = retryAfterMs(response) ?? backoffDelayMs(attempt);
			// Return the rate limit when its delay exceeds our retry budget.
			if (wait > MAX_RETRY_AFTER_MS || !canWait(wait)) return response;
			await discardBody(response);
			await sleep(wait);
			continue;
		}

		// 5xx: only safe to retry for idempotent reads (mutation may have executed).
		const backoff = backoffDelayMs(attempt);
		if (
			idempotent &&
			response.status >= 500 &&
			response.status <= 599 &&
			!isLastAttempt &&
			canWait(backoff)
		) {
			await discardBody(response);
			await sleep(backoff);
			continue;
		}

		return response;
	}

	// Exhausted all attempts via thrown errors.
	throw lastThrown instanceof Error
		? lastThrown
		: new Error("descopeFetch: all attempts failed");
}

/**
 * A read with a deadline. Cutting a slow attempt and sending it again threw
 * away an answer that was still on its way: after two 700 ms cuts the third
 * attempt no longer fitted, so a check that had 300 ms left failed fast as
 * unavailable. Instead every copy runs until the deadline, and a new copy is
 * sent each `timeoutMs` while one is still outstanding. The first final
 * response wins and the others are aborted. A 5xx, 429 or network error with
 * no copy outstanding is sent again after the usual backoff.
 */
async function hedgedRead(
	url: string,
	init: RequestInit,
	opts: {
		fetchImpl: typeof fetch;
		deadline: number;
		timeoutMs: number;
		maxAttempts: number;
		minAttemptMs: number;
		readErrorResponse: DescopeFetchOptions["readErrorResponse"];
	},
): Promise<Response> {
	const {
		fetchImpl,
		deadline,
		timeoutMs,
		maxAttempts,
		minAttemptMs,
		readErrorResponse,
	} = opts;
	if (deadline - Date.now() <= 0)
		throw new Error("descopeFetch: deadline passed before the request");
	type Settled = {
		id: number;
		response?: Response;
		error?: unknown;
	};
	const controllers = new Map<number, AbortController>();
	const pending = new Map<number, Promise<Settled>>();
	const timer = setTimeout(
		() => {
			for (const controller of controllers.values()) controller.abort();
		},
		Math.max(0, deadline - Date.now()),
	);
	let sent = 0;
	let nextAt = Date.now();
	let last: Settled | undefined;
	const launch = () => {
		const id = sent++;
		const controller = new AbortController();
		controllers.set(id, controller);
		pending.set(
			id,
			(async (): Promise<Settled> => {
				try {
					const response = await fetchImpl(url, {
						...init,
						signal: controller.signal,
					});
					return {
						id,
						response: await prepareResponse(response, true, readErrorResponse),
					};
				} catch (error) {
					return { id, error };
				}
			})(),
		);
		nextAt = Date.now() + timeoutMs;
	};
	try {
		while (true) {
			const canLaunch =
				sent < maxAttempts &&
				deadline - Math.max(nextAt, Date.now()) >= minAttemptMs;
			if (sent === 0 || (canLaunch && Date.now() >= nextAt)) {
				launch();
				continue;
			}
			if (pending.size === 0 && !canLaunch) break;
			let wake: ReturnType<typeof setTimeout> | undefined;
			const races: Promise<Settled | null>[] = [...pending.values()];
			if (canLaunch)
				races.push(
					new Promise((resolve) => {
						wake = setTimeout(
							() => resolve(null),
							Math.max(0, nextAt - Date.now()),
						);
					}),
				);
			const settled = await Promise.race(races);
			clearTimeout(wake);
			if (!settled) continue;
			pending.delete(settled.id);
			controllers.delete(settled.id);
			const status = settled.response?.status;
			if (
				settled.response &&
				status !== 429 &&
				!(status !== undefined && status >= 500 && status <= 599)
			)
				return settled.response;
			if (last?.response) await discardBody(last.response);
			last = settled;
			if (pending.size > 0) continue;
			const wait =
				(settled.response && retryAfterMs(settled.response)) ??
				backoffDelayMs(sent - 1);
			if (wait > MAX_RETRY_AFTER_MS) break;
			nextAt = Date.now() + wait;
		}
	} finally {
		clearTimeout(timer);
		for (const controller of controllers.values()) controller.abort();
	}
	if (last?.response) return last.response;
	throw last?.error instanceof Error
		? last.error
		: new Error("descopeFetch: all attempts failed");
}

/**
 * Descope Management API credentials — the `{projectId}:{managementKey}` pair
 * that authorizes every non-SDK management/AIH call.
 */
export interface DescopeManagementAuth {
	DESCOPE_PROJECT_ID: string;
	DESCOPE_MANAGEMENT_KEY: string;
}

export interface DescopeManagementRequest {
	/**
	 * Fully-resolved request URL. Callers own base-url selection (subsystems use
	 * different defaults and trailing-slash policies), so this helper never folds
	 * one in — matching descopeFetch's own base-url contract.
	 */
	url: string;
	method: "GET" | "POST";
	/** JSON-encoded into the request body when provided. */
	body?: unknown;
	/** Retry-safety: true for reads / stateless issuance, false for mutations. */
	idempotent: boolean;
	/**
	 * Prefix for the thrown Error on a non-ok status; suffixed with
	 * ` [<status> <statusText>]: <body>`.
	 */
	errorPrefix: string;
	/** See {@link DescopeFetchOptions.deadline}. */
	deadline?: number;
	timeoutMs?: number;
	minAttemptMs?: number;
}

/**
 * Shared Descope Management API fetch. The one primitive behind the previously
 * duplicated per-module wrappers: it builds the `Bearer {projectId}:{key}` auth
 * header, delegates to `descopeFetch` (so per-attempt timeout + retry-safety are
 * preserved unchanged), and throws on a non-ok status. Returns the ok `Response`
 * with its body intact so each caller parses its own payload shape.
 */
export async function descopeManagementFetch(
	auth: DescopeManagementAuth,
	request: DescopeManagementRequest,
): Promise<Response> {
	const response = await descopeFetch(
		request.url,
		{
			method: request.method,
			headers: {
				Authorization: `Bearer ${auth.DESCOPE_PROJECT_ID}:${auth.DESCOPE_MANAGEMENT_KEY}`,
				"Content-Type": "application/json",
			},
			body:
				request.body === undefined ? undefined : JSON.stringify(request.body),
		},
		{
			idempotent: request.idempotent,
			deadline: request.deadline,
			timeoutMs: request.timeoutMs,
			minAttemptMs: request.minAttemptMs,
		},
	);

	if (!response.ok) {
		const bodyText = await response.text().catch(() => "(no body)");
		throw new Error(
			`${request.errorPrefix} [${response.status} ${response.statusText}]: ${bodyText}`,
		);
	}

	return response;
}
