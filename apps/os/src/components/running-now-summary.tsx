import { germanCopy } from "@/shared/os-copy-de";
import { Pulse } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { LayerCard, LayerCardPrimary } from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { runningCount, useRunningWork } from "@/lib/running-work";
import { workHref } from "@/lib/work-home-search";

/** Home's count of running work; opens the same tasks in Work. */
export function RunningNowSummary() {
	const running = useRunningWork();
	return (
		<LayerCard>
			<LayerCardPrimary className="p-0">
				<Link
					className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-3"
					href={workHref({ tab: "in-progress", show: "running" })}
					variant="collection"
				>
					<Pulse aria-hidden className="shrink-0 text-kumo-subtle" size={16} />
					<span className="min-w-0 flex-1 text-kumo-default type-tedix-control">
						{germanCopy("Running now", "Läuft gerade")}
					</span>
					{running.ready ? (
						<Badge
							variant={running.rows.length ? "success" : "secondary"}
							className="tabular-nums"
						>
							{runningCount(running)}
						</Badge>
					) : running.error ? (
						<span className="text-kumo-subtle type-tedix-caption">
							{germanCopy("Unavailable", "Nicht verfügbar")}
						</span>
					) : (
						<>
							<Skeleton aria-hidden className="h-5 w-8" />
							<span className="sr-only">
								{germanCopy("Loading", "Wird geladen")}
							</span>
						</>
					)}
				</Link>
			</LayerCardPrimary>
		</LayerCard>
	);
}
