import { formatCount, formatUsd } from "@/lib/format";
import { formatDateTime } from "@/lib/time";

export function formatUsageValue(value: number, showCost: boolean) {
	return showCost ? formatUsd(value) : formatCount(value);
}

export function formatUsageBucket(bucket: string, hourly: boolean) {
	return hourly
		? formatDateTime(bucket + ":00:00Z", { hour: "numeric", timeZone: "UTC" })
		: formatDateTime(bucket + "T00:00:00Z", {
				month: "short",
				day: "numeric",
				timeZone: "UTC",
			});
}

const UNPRICED_REASONS: Record<string, string> = {
	provider_receipt_unpriced: "Provider receipt has no usable price",
	missing_provider_receipt: "Provider receipt is missing",
	expired_without_usage: "Run expired before usage was recorded",
	missing_usage: "Token usage was not recorded",
	missing_request_usage:
		"Individual request sizes are needed to price this run",
	missing_model_or_provider: "Model or provider was not recorded",
	missing_rate: "No governed rate matches the recorded usage",
	rate_scope_unavailable: "No usable rate in the selected scope",
	unpriced_mixed_model_samples: "Some model samples could not be priced",
	rate_lookup_failed: "Rate lookup failed",
	pricing_details_unavailable: "The run predates pricing diagnostics",
	no_subscription_allocation: "No plan cost could be allocated",
	missing_subscription_usage: "Subscription usage was not recorded",
};

export function formatUnpricedReason(reason: string) {
	return UNPRICED_REASONS[reason] ?? reason;
}
