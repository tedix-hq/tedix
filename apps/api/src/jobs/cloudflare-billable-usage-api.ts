import type { BillableUsageRow } from "./cloudflare-billable-usage-rows";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export type CloudflareBillableUsageFailure =
	| "http_status"
	| "invalid_json"
	| "non_object"
	| "api_failure";

export class CloudflareBillableUsageError extends Error {
	override name = "CloudflareBillableUsageError";
	constructor(
		message: string,
		readonly status: number,
		readonly reason: CloudflareBillableUsageFailure,
		// Cloudflare error codes only, so callers can log them without the
		// account id that the message carries.
		readonly apiCodes: number[] = [],
	) {
		super(message);
	}
}

function cloudflareErrorCodes(errors: unknown): number[] {
	if (!Array.isArray(errors)) return [];
	return errors.flatMap((error: unknown) =>
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "number"
			? [error.code]
			: [],
	);
}

/**
 * Fetch one account's billable usage for an explicit window.
 *
 * `from`/`to` are ISO dates (YYYY-MM-DD). Omitting them returns the current
 * billing period, but this job always passes a window so a re-run is
 * reproducible rather than dependent on when the cron fired.
 */
export async function fetchBillableUsage(
	env: { CF_ACCOUNT_ID: string; CF_BILLING_TOKEN: string },
	window: { from: string; to: string },
	signal?: AbortSignal,
): Promise<BillableUsageRow[]> {
	const query = new URLSearchParams(window);
	const res = await fetch(
		`${CF_API_BASE}/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/billable-usage?${query}`,
		{ headers: { Authorization: `Bearer ${env.CF_BILLING_TOKEN}` }, signal },
	);
	if (!res.ok) {
		// Name the status: a 403 here means the token lacks Billing Read, which
		// is a different fix from a 404 (wrong account path) — and the previous
		// Gateway-credential incident showed how expensive an unnamed
		// Cloudflare auth failure is to diagnose.
		throw new CloudflareBillableUsageError(
			`Cloudflare billable-usage returned HTTP ${res.status} for account ${env.CF_ACCOUNT_ID}`,
			res.status,
			"http_status",
		);
	}
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		throw new CloudflareBillableUsageError(
			`Cloudflare billable-usage returned a body that is not JSON (HTTP ${res.status})`,
			res.status,
			"invalid_json",
		);
	}
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		throw new CloudflareBillableUsageError(
			`Cloudflare billable-usage returned a non-object body (HTTP ${res.status})`,
			res.status,
			"non_object",
		);
	}
	if ("success" in body && body.success === false) {
		const errors = "errors" in body ? body.errors : undefined;
		throw new CloudflareBillableUsageError(
			`Cloudflare billable-usage reported failure: ${JSON.stringify(errors ?? [])}`,
			res.status,
			"api_failure",
			cloudflareErrorCodes(errors),
		);
	}
	return "result" in body && Array.isArray(body.result) ? body.result : [];
}
