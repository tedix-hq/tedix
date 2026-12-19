import {
	safeErrorClassification,
	safeExceptionTopology,
} from "./safe-log-metadata";

interface AEQueryResult<T = Record<string, unknown>> {
	data: T[];
	rows: number;
	rows_before_limit_at_least: number;
}

/**
 * Check if AE query env vars are configured.
 * Returns false during local dev when Worker secrets aren't available.
 */
export function hasAEConfig(env: CloudflareEnv): boolean {
	return !!(
		env.CF_ACCOUNT_ID &&
		env.CF_ANALYTICS_TOKEN &&
		env.ANALYTICS_ENGINE_DATASET
	);
}

export function hasWidgetAEConfig(env: CloudflareEnv): boolean {
	return !!(
		env.CF_ACCOUNT_ID &&
		env.CF_ANALYTICS_TOKEN &&
		env.WIDGET_ANALYTICS_DATASET
	);
}

/** An Analytics Engine SQL API failure, with the query that hit it. */
export class AEQueryError extends Error {
	constructor(
		readonly queryName: string,
		readonly status: number | undefined,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "AEQueryError";
	}
}

// A page load fans out dozens of queries (one per Code Mode execution chunk,
// per period, per panel). Cap how many reach the SQL API at once per isolate.
const MAX_CONCURRENT_AE_QUERIES = 6;
const AE_QUERY_TIMEOUT_MS = 15_000;
const AE_ERROR_SNIPPET_CHARS = 400;
const AE_ERROR_READ_BYTES = 4096;
let activeAEQueries = 0;
const waitingAEQueries: Array<() => void> = [];

async function acquireAEQuerySlot(): Promise<void> {
	if (activeAEQueries < MAX_CONCURRENT_AE_QUERIES) {
		activeAEQueries += 1;
		return;
	}
	await new Promise<void>((resolve) => waitingAEQueries.push(resolve));
}

function releaseAEQuerySlot(): void {
	const next = waitingAEQueries.shift();
	if (next) next();
	else activeAEQueries -= 1;
}

/**
 * Execute a SQL query against Analytics Engine.
 * Returns typed rows or throws an AEQueryError naming `queryName`.
 */
export async function queryAE<T = Record<string, unknown>>(
	env: CloudflareEnv,
	sql: string,
	queryName = "unnamed",
): Promise<AEQueryResult<T>> {
	const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`;

	await acquireAEQuerySlot();
	// The timer starts once the query holds a slot and covers the body read, so
	// a stalled response cannot hold the slot indefinitely.
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), AE_QUERY_TIMEOUT_MS);
	try {
		let response: Response;
		try {
			response = await fetch(url, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`,
					"Content-Type": "text/plain",
				},
				body: sql,
				signal: controller.signal,
			});
		} catch (error) {
			throw aeRequestError(queryName, controller.signal, error);
		}

		try {
			if (!response.ok) {
				const snippet = await readErrorSnippet(response);
				throw new AEQueryError(
					queryName,
					response.status,
					`AE SQL API error (${response.status}): ${snippet}`,
				);
			}

			return (await response.json()) as AEQueryResult<T>;
		} catch (error) {
			if (error instanceof AEQueryError) throw error;
			throw aeRequestError(queryName, controller.signal, error);
		}
	} finally {
		clearTimeout(timer);
		releaseAEQuerySlot();
	}
}

/**
 * Read at most the first bytes of an error body and cancel the rest, so a
 * large upstream response cannot flow into the error message.
 */
async function readErrorSnippet(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder();
	let text = "";
	let received = 0;
	try {
		while (
			text.length <= AE_ERROR_SNIPPET_CHARS &&
			received < AE_ERROR_READ_BYTES
		) {
			const { done, value } = await reader.read();
			if (done) break;
			received += value.byteLength;
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return text.length > AE_ERROR_SNIPPET_CHARS
		? `${text.slice(0, AE_ERROR_SNIPPET_CHARS)}…`
		: text;
}

function aeRequestError(
	queryName: string,
	signal: AbortSignal,
	cause: unknown,
): AEQueryError {
	return new AEQueryError(
		queryName,
		undefined,
		signal.aborted
			? `AE SQL API request timed out after ${AE_QUERY_TIMEOUT_MS}ms`
			: "AE SQL API request failed",
		{ cause },
	);
}

/**
 * Log an Analytics Engine failure with the procedure, query name and HTTP
 * status. The `logs` runner shows `phase`, `status` and `query`; the AE
 * response text is never logged.
 */
export function logAEQueryFailure(procedure: string, error: unknown): void {
	const aeError = error instanceof AEQueryError ? error : undefined;
	console.error("[Analytics] AE query failed", {
		event: "analytics.ae_query_failed",
		phase: procedure,
		query: aeError?.queryName ?? "unknown",
		status: aeError?.status,
		...safeErrorClassification(error),
		exception: safeExceptionTopology(error),
	});
}

export function normalizeAEDatetime(value: string | undefined): string | null {
	if (!value) return null;
	const normalized = value.includes("T")
		? value
		: `${value.replace(" ", "T")}Z`;
	const timestamp = Date.parse(normalized);
	return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * SQL string escaping for AE queries (ClickHouse dialect).
 * Prevents injection by escaping quotes and backslashes.
 */
export function escapeSql(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Convert ISO 8601 datetime to AE-compatible format.
 * AE's toDateTime() requires 'YYYY-MM-DD HH:MM:SS' — rejects millis and 'Z'.
 */
export function toAEDatetime(iso: string): string {
	return iso
		.replace("T", " ")
		.replace(/\.\d{3}Z$/, "")
		.replace(/Z$/, "");
}
