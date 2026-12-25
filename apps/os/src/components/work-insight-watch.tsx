import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { workHomeSearch, type WorkHomeSearch } from "@/lib/work-home-search";
import { WORK_INSIGHT_METRICS as metrics } from "@tedix/api-contract/schemas/work-activity";
import { Button } from "./kumo/button";
import { toast } from "./kumo/toast";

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
					? "Following this measure across Work on this device"
					: "Stopped following",
			);
		} catch {
			toast.warning("Could not save this view on this device");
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
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => {
			if (!document.hidden) setNow(Date.now());
		}, 300000);
		return () => clearInterval(timer);
	}, []);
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
			Following · {metrics[metric]} ·{" "}
			{count ?? (result.isPending ? "…" : "Unavailable")} in 24h
		</Button>
	);
}
