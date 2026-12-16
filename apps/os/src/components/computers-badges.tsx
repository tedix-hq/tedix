import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { sentenceCase } from "@/lib/format";
import type { SkipCategory } from "@/lib/runner-skip-reasons";
import { absoluteTime, relativeTime } from "@/lib/time";
import type {
	WorkAttemptProjection,
	runnerTodayOutcomes,
} from "@/lib/work-runners";

export function TimeWithTooltip({
	iso,
	now,
	prefix,
}: {
	iso: string;
	now: number;
	prefix?: string;
}) {
	const exact = absoluteTime(iso);
	const rel = relativeTime(iso, new Date(now));
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<time
						dateTime={iso}
						tabIndex={0}
						className="cursor-default whitespace-nowrap text-kumo-subtle underline decoration-kumo-hairline decoration-dotted underline-offset-2"
					/>
				}
			>
				{prefix ? `${prefix} ${rel}` : rel}
			</TooltipTrigger>
			<TooltipContent>{exact}</TooltipContent>
		</Tooltip>
	);
}

export function plural(
	count: number,
	singular: string,
	pluralForm = `${singular}s`,
) {
	return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function skipBadgeVariant(
	category: SkipCategory,
): "warning" | "error" | "secondary" {
	switch (category) {
		case "coordinator_hold":
		case "held":
		case "waiting_on_person":
		case "approval":
		case "quota":
		case "parked":
		case "access":
			return "warning";
		default:
			return "secondary";
	}
}

export function attemptOutcomeBadge(
	attempt: WorkAttemptProjection["attempt"],
): {
	label: string;
	variant: "success" | "secondary" | "warning" | "error" | "info";
} {
	if (attempt.outcome === "succeeded") {
		return { label: "Succeeded", variant: "success" };
	}
	if (attempt.outcome === "landed_unverified") {
		return { label: "Shipped, not checked", variant: "info" };
	}
	if (
		attempt.outcome === "failed" ||
		attempt.outcome === "expired" ||
		attempt.outcome === "rejected"
	) {
		return {
			label:
				attempt.outcome === "expired"
					? "Expired"
					: attempt.outcome === "rejected"
						? "Rejected"
						: "Failed",
			variant: "error",
		};
	}
	if (attempt.outcome === "cancelled") {
		return { label: "Cancelled", variant: "secondary" };
	}
	if (attempt.runtimeState === "waiting") {
		return { label: "Waiting", variant: "warning" };
	}
	if (attempt.runtimeState === "running") {
		return { label: "Working", variant: "success" };
	}
	if (attempt.runtimeState === "queued") {
		return { label: "Queued", variant: "secondary" };
	}
	if (attempt.runtimeState === "retrying") {
		return { label: "Retrying", variant: "warning" };
	}
	return { label: sentenceCase(attempt.runtimeState), variant: "secondary" };
}

type TodayBadge = {
	count: number;
	label: string;
	detail?: string;
	variant: "success" | "error" | "info" | "warning";
};

export function todayBadges(outcomes: ReturnType<typeof runnerTodayOutcomes>) {
	const badges: TodayBadge[] = [
		{ count: outcomes.succeeded, label: "succeeded", variant: "success" },
		{ count: outcomes.failed, label: "failed", variant: "error" },
		{
			count: outcomes.landedUnverified,
			label: "shipped",
			detail: "shipped, not checked",
			variant: "info",
		},
		{
			count: outcomes.waitingOnPerson,
			label: "waiting",
			detail: "waiting for you",
			variant: "warning",
		},
	];
	return badges.filter(({ count }) => count > 0);
}
