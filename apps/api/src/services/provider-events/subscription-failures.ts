import { updateProviderEventSubscription } from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import { SlackHistoryError, type Subscription } from "./types";

export const RECONCILE_INTERVAL_MS = 5 * 60_000;
const TIMEOUT_RETRY_MS = 30_000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;
/** Timeouts so far in the current retry run, or null when lastError is not one. */
export function consecutiveTimeouts(lastError: string | null) {
	const match = lastError?.match(
		/^Provider request timed out \((\d+) of \d+\)/,
	);
	return match ? Number(match[1]) : null;
}

export async function recordSubscriptionFailure(
	context: BaseContext,
	row: Subscription,
	error: unknown,
	expectedLeaseUntil?: string,
) {
	// Never persist/log upstream response bodies, bearer tokens or callback secrets.
	const errorName = error instanceof Error ? error.name : typeof error;
	const code =
		error instanceof Error && "code" in error && typeof error.code === "string"
			? error.code
			: "none";
	// The MCP SDK also uses this code for other HTTP statuses.
	if (
		expectedLeaseUntil !== undefined &&
		row.adapter === "mcp_events" &&
		row.deliveryMode === "poll" &&
		code === "CLIENT_HTTP_NOT_IMPLEMENTED" &&
		error instanceof Error &&
		"status" in error &&
		error.status === 501
	) {
		await updateProviderEventSubscription(
			context.db,
			row.organizationId,
			row.id,
			{
				status: "error",
				lastError:
					"Upstream MCP server does not implement event polling; retrying in one hour",
				nextReconcileAt: new Date(Date.now() + 60 * 60_000).toISOString(),
				leaseUntil: null,
			},
			expectedLeaseUntil,
		);
		return;
	}
	const messageChars = error instanceof Error ? error.message.length : 0;
	// Fields live in the message string: log viewers drop console object arguments.
	console.error(
		`[provider-events] operation failed subscription=${row.id} adapter=${row.adapter} errorName=${errorName} code=${code} messageChars=${messageChars}`,
	);
	if (errorName === "TimeoutError" || code === "REQUEST_TIMEOUT") {
		const timeouts = (consecutiveTimeouts(row.lastError) ?? 0) + 1;
		if (timeouts < MAX_CONSECUTIVE_TIMEOUTS) {
			// A transient timeout keeps the status and retries sooner with backoff.
			await updateProviderEventSubscription(
				context.db,
				row.organizationId,
				row.id,
				{
					lastError: `Provider request timed out (${timeouts} of ${MAX_CONSECUTIVE_TIMEOUTS}); retrying`,
					nextReconcileAt: new Date(
						Date.now() + TIMEOUT_RETRY_MS * 2 ** (timeouts - 1),
					).toISOString(),
					leaseUntil: null,
				},
				expectedLeaseUntil,
			);
			return;
		}
		await updateProviderEventSubscription(
			context.db,
			row.organizationId,
			row.id,
			{
				status: "error",
				lastError: `Provider request timed out ${timeouts} times in a row; check that the provider is reachable`,
				nextReconcileAt: new Date(
					Date.now() + RECONCILE_INTERVAL_MS,
				).toISOString(),
				leaseUntil: null,
			},
			expectedLeaseUntil,
		);
		return;
	}
	const message =
		error instanceof SlackHistoryError ||
		(error instanceof Error &&
			/^Provider request failed \(\d+\)$/.test(error.message))
			? error.message
			: "Provider event operation failed; verify connection, workflow and provider permissions";
	await updateProviderEventSubscription(
		context.db,
		row.organizationId,
		row.id,
		{
			status: "error",
			lastError: message,
			nextReconcileAt: new Date(
				Date.now() + RECONCILE_INTERVAL_MS,
			).toISOString(),
			leaseUntil: null,
		},
		expectedLeaseUntil,
	);
}
