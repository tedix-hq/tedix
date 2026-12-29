import { useId } from "react";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { Badge } from "@/components/kumo/badge";
import { WithTooltip } from "@/components/kumo/tooltip";
import { absoluteTime, relativeTime } from "@/lib/time";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import { hasOwnCredential, type ProviderSpend } from "./coding-models-shared";

type StatusVariant = "success" | "error" | "warning" | "secondary";

export type ProviderStatus = {
	label: string;
	variant: StatusVariant;
	/** One plain sentence on what the status is based on. */
	detail: string;
	checkedAt?: string;
};

export function providerStatus(
	provider: RunnerProvider,
	live: ProviderSummary | undefined,
	spend: ProviderSpend | undefined,
	check: { checkedAt: string; ok: boolean } | undefined,
): ProviderStatus {
	if (!provider.enabled)
		return {
			label: "Off",
			variant: "secondary",
			detail: "Tedix skips this provider.",
		};
	if (
		provider.monthlySpendLimitUsd !== undefined &&
		spend &&
		spend.costUsd >= provider.monthlySpendLimitUsd
	)
		return {
			label: "Spend limit reached",
			variant: "warning",
			detail:
				"Calls to this provider are blocked until the UTC month resets or the limit is raised.",
		};
	if (
		check &&
		(!spend?.lastErrorAt || check.checkedAt >= spend.lastErrorAt) &&
		(!spend?.lastSuccessAt || check.checkedAt >= spend.lastSuccessAt)
	)
		return {
			label: check.ok ? "Working" : "Error",
			variant: check.ok ? "success" : "error",
			detail: check.ok
				? "The connection check passed."
				: "The connection check failed.",
			checkedAt: check.checkedAt,
		};
	if (
		spend?.lastErrorAt &&
		(!spend.lastSuccessAt || spend.lastErrorAt > spend.lastSuccessAt)
	)
		return {
			label: "Error",
			variant: "error",
			detail: `The last call failed ${absoluteTime(spend.lastErrorAt)}${spend.lastErrorModel ? ` (${spend.lastErrorModel})` : ""}.`,
			checkedAt: spend.lastErrorAt,
		};
	// Computer sign-in reports do not measure hosted gateway connectivity.
	if (provider.kind === "gateway") live = undefined;
	if (live?.statusTone === "error")
		return { label: "Error", variant: "error", detail: live.statusLabel };
	if (spend?.lastSuccessAt)
		return {
			label: "Working",
			variant: "success",
			detail: `The last call worked ${absoluteTime(spend.lastSuccessAt)}.`,
			checkedAt: spend.lastSuccessAt,
		};
	if (provider.kind === "gateway")
		return {
			label: "Not checked",
			variant: "secondary",
			detail: "Open the gateway and test its connection.",
		};
	if (live?.connected === true)
		return { label: "Working", variant: "success", detail: live.statusLabel };
	if (live?.connected === false)
		return { label: "Not ready", variant: "warning", detail: live.statusLabel };
	if (hasOwnCredential(provider))
		return {
			label: "Check pending",
			variant: "secondary",
			detail: "Waiting for a scheduled connection check.",
		};
	if (provider.kind === "tedix_included")
		return {
			label: "On",
			variant: "secondary",
			detail: "Tedix runs it for you. No recent call shows whether it works.",
		};
	return {
		label: "Needs a computer",
		variant: "secondary",
		detail:
			"No computer that is online reports it. Sign in to it on a computer that runs Tedix.",
	};
}

export function StatusBadge({
	status,
	compact = false,
}: {
	status: ProviderStatus;
	compact?: boolean;
}) {
	const detailId = useId();
	return (
		<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
			<WithTooltip label={status.detail}>
				<span
					tabIndex={compact ? undefined : 0}
					aria-describedby={detailId}
					className="inline-flex cursor-default rounded-md outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus"
				>
					<Badge appearance="dot" variant={status.variant}>
						{status.label}
					</Badge>
				</span>
			</WithTooltip>
			<span id={detailId} className="sr-only">
				{status.detail}
			</span>
			{status.checkedAt && (
				<time
					dateTime={status.checkedAt}
					title={absoluteTime(status.checkedAt)}
					className="text-kumo-subtle type-tedix-caption"
				>
					{compact
						? relativeTime(status.checkedAt)
						: `As of ${absoluteTime(status.checkedAt)}`}
				</time>
			)}
		</span>
	);
}
