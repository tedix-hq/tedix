import { Skeleton } from "@/components/kumo/skeleton";
import type { WorkRunAttempt } from "@/components/work-item-run";
import { formatDateTime } from "@/lib/time";

export function RunSkeleton() {
	return (
		<div role="status" aria-label="Loading run" className="grid gap-3">
			<Skeleton className="h-12" />
			<div aria-hidden className="grid gap-2">
				{Array.from({ length: 4 }, (_, index) => (
					<Skeleton key={index} className="h-14" />
				))}
			</div>
		</div>
	);
}

export function formatRunTime(timestamp: number | string) {
	return formatDateTime(timestamp, {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
		timeZoneName: "short",
	});
}

export function runOutcome(live: boolean, attempt?: WorkRunAttempt) {
	if (live)
		return attempt?.runtimeState === "retrying" ? "Retrying" : "Running";
	switch (attempt?.outcome) {
		case "succeeded":
			return "Succeeded";
		case "landed_unverified":
			return "Change saved, not checked";
		case "waiting_on_user":
			return "Waiting on your answer";
		case "failed":
			return "Failed";
		case "rejected":
			return "Rejected";
		case "cancelled":
			return "Stopped";
		case "expired":
			return "Stopped reporting";
		default:
			return null;
	}
}
