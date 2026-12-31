import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { useWorkChangeTime } from "@/lib/use-work-change-time";
import { workHomeSearch, type WorkHomeSearch } from "@/lib/work-home-search";
import { WORK_INSIGHT_METRICS as metrics } from "@tedix/api-contract/schemas/work-activity";
import { Button } from "./kumo/button";
import { toast } from "./kumo/toast";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";

const metricLabelsDe: Record<keyof typeof metrics, string> = {
	"work.went_live": "Änderungen veröffentlicht",
	"work.landed": "Änderungen gespeichert",
	"work.completed": "Aufgaben abgeschlossen",
	"attempt.started": "Läufe gestartet",
	"work.review_failed": "Prüfungen fehlgeschlagen",
	"work.reopened": "Aufgaben erneut geöffnet",
};

export function insightMetricLabel(metric: keyof typeof metrics) {
	return germanCopy(metrics[metric], metricLabelsDe[metric]);
}

export function useInsightDevice() {
	const scope = useQuery(userPreferencesQueryOptions()).data?.scope;
	const key = scope
		? "work.insights." + JSON.stringify([scope.organizationId, scope.userId])
		: undefined;
	const [stored, setStored] = useState<{ key: string; view: WorkHomeSearch }>();
	useEffect(() => {
		if (!key) return;
		try {
			const view = workHomeSearch(
				JSON.parse(localStorage.getItem(key + ".watch") ?? "{}"),
			);
			if (view.metric && Object.hasOwn(metrics, view.metric))
				setStored({ key, view });
		} catch {
			setStored(undefined);
		}
	}, [key]);
	function follow(view?: WorkHomeSearch) {
		if (!key) return;
		try {
			if (view) localStorage.setItem(key + ".watch", JSON.stringify(view));
			else localStorage.removeItem(key + ".watch");
			setStored(view ? { key, view } : undefined);
			toast.success(
				view
					? germanCopy(
							"Following this number across Work on this device",
							"Diese Kennzahl wird auf diesem Gerät im Aufgabenbereich angezeigt",
						)
					: germanCopy(
							"Stopped following",
							"Kennzahl wird nicht mehr verfolgt",
						),
			);
		} catch {
			toast.warning(
				germanCopy(
					"Could not save this view on this device",
					"Die Ansicht konnte auf diesem Gerät nicht gespeichert werden",
				),
			);
		}
	}
	return {
		key,
		followed: stored?.key === key ? stored?.view : undefined,
		follow,
	};
}
export function WorkInsightWatch({
	navigate,
}: {
	navigate: (s: WorkHomeSearch) => void;
}) {
	const { followed } = useInsightDevice();
	return followed ? <Watch view={followed} navigate={navigate} /> : null;
}
function Watch({
	view,
	navigate,
}: {
	view: WorkHomeSearch;
	navigate: (s: WorkHomeSearch) => void;
}) {
	useOsLocale();
	const now = useWorkChangeTime(300_000);
	const metric = view.metric as keyof typeof metrics;
	const result = useQuery({
		...osQuery.workItems.listActivity.queryOptions({
			input: {
				projectId: view.project,
				objectiveId: view.goal,
				eventTypes: [metric],
				limit: 1,
				insights: {
					actorId: view.actor,
					from: new Date(now - 86400000).toISOString(),
					until: new Date(now).toISOString(),
				},
			},
		}),
		retry: false,
	});
	const count = result.data?.insightTotals?.find(
		(row) => row.eventType === metric,
	)?.count;
	return (
		<Button
			className="w-fit max-w-full whitespace-normal"
			variant="outline"
			onClick={() => navigate(view)}
		>
			{germanCopy("Following", "Verfolgt")} · {insightMetricLabel(metric)} ·{" "}
			{count ??
				(result.isPending
					? "…"
					: germanCopy("Unavailable", "Nicht verfügbar"))}{" "}
			{germanCopy("in 24h", "in 24 Std.")}
		</Button>
	);
}
