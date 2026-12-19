import type {
	AuthHeaderCandidate,
	RestCallResult,
	RestRoute,
} from "./cms-proxy-rest-types";
import { safeJsonParse } from "./cms-proxy-runtime";

const CMS_REST_REQUEST_TIMEOUT_MS = 15_000;

function shouldRetryAuthCandidate(
	resp: Response,
	hasNextCandidate: boolean,
): boolean {
	if (!hasNextCandidate) return false;
	// A 403 is an authorization decision by Emdash. Never change identity to
	// evade it; only recover from an invalid/unrecognized credential (401).
	return resp.status === 401;
}

async function fetchCmsRestWithTimeout(
	doFetch: (url: string, init: RequestInit) => Promise<Response>,
	url: string,
	init: RequestInit,
	timeoutMs: number,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await doFetch(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

function cmsRestFetchErrorMessage(err: unknown, timeoutMs: number): string {
	const message = err instanceof Error ? err.message : String(err);
	const abortName =
		err && typeof err === "object" && "name" in err
			? String((err as { name?: unknown }).name)
			: "";
	if (abortName === "TimeoutError") return "CMS REST request timed out";
	if (abortName === "AbortError" || message.toLowerCase().includes("abort")) {
		return `CMS REST request timed out after ${timeoutMs}ms`;
	}
	return message;
}

export async function executeCmsRestRequest(
	authCandidates: AuthHeaderCandidate[],
	doFetch: (url: string, init: RequestInit) => Promise<Response>,
	method: RestRoute["method"],
	url: string,
	body: Record<string, unknown> | FormData | undefined,
	timeoutMs = CMS_REST_REQUEST_TIMEOUT_MS,
): Promise<RestCallResult> {
	let lastFailure: {
		status: number;
		text: string;
		authSource: AuthHeaderCandidate["source"];
	} | null = null;

	// Tenant workers cold-start in ~13-15s, racing the per-attempt timeout —
	// the aborted first attempt still warms the isolate, so one retry for
	// idempotent reads turns a spurious first-call failure into a ~2-3s
	// success. Writes never retry (the aborted request may have applied).
	const maxPasses = method === "GET" ? 2 : 1;
	for (let pass = 0; pass < maxPasses; pass++) {
		if (pass > 0 && !isCmsRestTimeoutFailure(lastFailure)) break;
		const result = await executeCmsRestPass(
			authCandidates,
			doFetch,
			method,
			url,
			body,
			timeoutMs,
		);
		if (result.outcome) return result.outcome;
		lastFailure = result.lastFailure;
	}
	return {
		ok: false,
		status: lastFailure?.status ?? 0,
		text: lastFailure?.text ?? "No auth candidate attempted",
		authSource: lastFailure?.authSource ?? "jwt",
	};
}

function isCmsRestTimeoutFailure(
	failure: { status: number; text: string } | null,
): boolean {
	return failure?.status === 0 && /timed out after/.test(failure.text);
}

async function executeCmsRestPass(
	authCandidates: AuthHeaderCandidate[],
	doFetch: (url: string, init: RequestInit) => Promise<Response>,
	method: RestRoute["method"],
	url: string,
	body: Record<string, unknown> | FormData | undefined,
	timeoutMs: number,
): Promise<{
	outcome?: RestCallResult;
	lastFailure: {
		status: number;
		text: string;
		authSource: AuthHeaderCandidate["source"];
	} | null;
}> {
	let lastFailure: {
		status: number;
		text: string;
		authSource: AuthHeaderCandidate["source"];
	} | null = null;

	for (let i = 0; i < authCandidates.length; i++) {
		const candidate = authCandidates[i]!;
		const headers: Record<string, string> = { ...candidate.headers };
		const isMultipart = body instanceof FormData;
		if (body && method !== "GET" && !isMultipart) {
			headers["Content-Type"] = "application/json";
		}

		let resp: Response;
		try {
			resp = await fetchCmsRestWithTimeout(
				doFetch,
				url,
				{
					method,
					headers,
					body:
						body && method !== "GET"
							? isMultipart
								? body
								: JSON.stringify(body)
							: undefined,
				},
				timeoutMs,
			);
		} catch (err) {
			lastFailure = {
				status: 0,
				text: cmsRestFetchErrorMessage(err, timeoutMs),
				authSource: candidate.source,
			};
			if (i < authCandidates.length - 1) continue;
			break;
		}

		const text = await resp.text();
		if (!resp.ok) {
			lastFailure = {
				status: resp.status,
				text,
				authSource: candidate.source,
			};
			if (shouldRetryAuthCandidate(resp, i < authCandidates.length - 1)) {
				continue;
			}
			break;
		}

		return {
			outcome: {
				ok: true,
				status: resp.status,
				text,
				json: safeJsonParse(text),
				authSource: candidate.source,
			},
			lastFailure,
		};
	}

	// A non-retryable NON-timeout failure (e.g. a 4xx) is terminal — surface
	// it as the outcome so the caller never re-runs the pass for it.
	if (lastFailure && !isCmsRestTimeoutFailure(lastFailure)) {
		return { outcome: { ok: false, ...lastFailure }, lastFailure };
	}
	return {
		lastFailure: lastFailure ?? {
			status: 0,
			text: "No auth candidate attempted",
			authSource: "jwt" as const,
		},
	};
}
