import { useMemo } from "react";
import { Badge } from "@/components/kumo/badge";
import { Meter } from "@/components/kumo/meter";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { paceLabel } from "@/lib/work-dashboard-metrics";
import type { WorkWave } from "@/lib/work-wave-bars";
import { WaveChart } from "@/lib/work-wave-chart";

/** Finished of total (cancelled apart) and pace, computed like the Engineering dashboard. */
export function EpicProgress({
	waves,
	openedAt,
	target,
}: {
	waves: readonly WorkWave[];
	openedAt: string;
	target: string | null;
}) {
	const cancelled = waves.filter(
		(wave) => wave.disposition === "cancelled",
	).length;
	const finished = waves.filter(
		(wave) => wave.disposition === "completed",
	).length;
	const total = waves.length - cancelled;
	const percent = total ? Math.round((finished / total) * 100) : 0;
	const pace = target ? paceLabel(openedAt, target, percent, Date.now()) : null;
	return (
		<PageSection aria-label="Progress" data-epic-progress>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text role="body">
					{total ? `${finished} of ${total} finished` : "No Work linked yet"}
					{cancelled ? ` · ${cancelled} cancelled` : ""}
				</Text>
				{pace && <Badge variant={pace.variant}>{pace.label}</Badge>}
			</div>
			<Meter label="Work group progress" hideLabel value={percent} />
		</PageSection>
	);
}

export function EpicTimeline({ waves }: { waves: readonly WorkWave[] }) {
	const formatting = useOsFormattingPreferences();
	const formatDate = useMemo(
		() => (timestamp: number) =>
			formatDateTime(
				timestamp,
				{ dateStyle: "medium", timeStyle: "short" },
				formatting.locale ?? undefined,
			),
		[formatting],
	);
	const ongoing = waves.some(
		(wave) =>
			wave.startedAt && !wave.endedAt && wave.disposition === "accepted",
	);
	const now = useNow(ongoing, 60_000);
	return (
		<PageSection aria-label="Work Item timeline">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Work Item timeline</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{waves.some((wave) => wave.startedAt) ? (
				<WaveChart
					waves={waves}
					now={ongoing ? now : 0}
					label="Work Item timelines"
					formatDate={formatDate}
				/>
			) : (
				<Text tone="secondary">
					The timeline shows linked Work Items once they start.
				</Text>
			)}
		</PageSection>
	);
}
