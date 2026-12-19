import { useQuery } from "@tanstack/react-query";
import type { WorkMapConfig } from "@tedix/api-contract/schemas/os-work-map";
import type {
	WorkMap,
	WorkMapActor,
} from "@tedix/api-contract/schemas/work-map";
import { useEffect, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Text } from "@/components/kumo/text";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { absoluteTime, formatDurationMs } from "@/lib/time";
import { WorkMapPurposeTree } from "./work-map-purpose-tree";
import { WorkMapLanes, WorkMapNotMoving } from "./work-map-status";
import { useWorkPrincipalNames } from "./work-operations-shared";
import {
	WorkListSkeleton,
	WorkReadFailure,
	WorkSurface,
} from "./work-surface-primitives";

/** Lanes must show a stop within a minute: poll at least every 10 s while open. */
const REFRESH_MS = 10_000;

function useActorName(organizationId: string | undefined) {
	const names = useWorkPrincipalNames(organizationId);
	return (actor: WorkMapActor) =>
		actor.type === "unassigned"
			? "Nobody yet: assign an owner"
			: (names.get(`${actor.type}:${actor.id}`) ??
				(actor.type === "user"
					? "A team member"
					: actor.type === "tedi"
						? "A tedi"
						: actor.type === "external_agent"
							? "An agent"
							: actor.type === "team"
								? "A team"
								: "Tedix"));
}

/** Keys seen on an earlier visit: report what changed, not the whole state. */
function useSeen(organizationId: string | undefined, keys: string[]) {
	const storageKey = organizationId
		? `tedix.work-map.seen.${organizationId}`
		: null;
	const [seen] = useState<Set<string> | null>(() => {
		if (!storageKey || typeof localStorage === "undefined") return null;
		try {
			const raw = localStorage.getItem(storageKey);
			return raw ? new Set(JSON.parse(raw) as string[]) : null;
		} catch {
			return null;
		}
	});
	const joined = keys.join("\n");
	useEffect(() => {
		if (!storageKey || !joined) return;
		const timer = setTimeout(() => {
			try {
				localStorage.setItem(storageKey, JSON.stringify(joined.split("\n")));
			} catch {}
		}, 5_000);
		return () => clearTimeout(timer);
	}, [storageKey, joined]);
	return (key: string) => Boolean(seen && !seen.has(key));
}

export function WorkMapApp({ config }: { config: WorkMapConfig }) {
	const query = useQuery({
		...workMapQueryOptions(config.stalledAfterHours),
		refetchInterval: REFRESH_MS,
		refetchIntervalInBackground: false,
	});
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 5_000);
		return () => clearInterval(timer);
	}, []);
	const map = query.data;
	const actorName = useActorName(map?.organizationId);
	const isNew = useSeen(map?.organizationId, [
		...(map?.notMoving.map((row) => `item:${row.workItemId}:${row.kind}`) ??
			[]),
		...(map?.lanes
			.filter((lane) => lane.state !== "up")
			.map((lane) => `lane:${lane.id}:${lane.state}`) ?? []),
	]);

	return (
		<WorkSurface
			title="Map"
			description="What is running, which purpose it serves, and what is not moving and who must act."
		>
			{query.isPending ? (
				<WorkListSkeleton />
			) : !map ? (
				<WorkReadFailure
					fallback="The map could not be read. Nothing below is known until it loads."
					title="Map unavailable"
					error={query.error}
					onRetry={query.refetch}
					retrying={query.isFetching}
				/>
			) : (
				<>
					<Freshness
						map={map}
						failed={query.isError}
						updatedAt={query.dataUpdatedAt}
						now={now}
					/>
					<WorkMapLanes lanes={map.lanes} now={now} isNew={isNew} />
					<WorkMapNotMoving
						map={map}
						now={now}
						actorName={actorName}
						isNew={isNew}
					/>
					<WorkMapPurposeTree map={map} now={now} />
				</>
			)}
		</WorkSurface>
	);
}

function Freshness({
	map,
	failed,
	updatedAt,
	now,
}: {
	map: WorkMap;
	failed: boolean;
	updatedAt: number;
	now: number;
}) {
	const age = Math.max(0, now - updatedAt);
	const stale = failed || age > REFRESH_MS * 3;
	return (
		<div className="flex flex-wrap items-center gap-2" aria-live="polite">
			{stale ? (
				<Badge variant="warning">Stale</Badge>
			) : (
				<Badge variant="success">Live</Badge>
			)}
			<Text tone="secondary">
				{stale
					? `The last refresh failed. Showing what was true ${formatDurationMs(age)} ago; do not read silence as quiet.`
					: `Updated ${absoluteTime(map.readAt)}. Refreshes every ${REFRESH_MS / 1000} seconds.`}
				{map.truncated ? " Only the newest 500 open items are shown." : ""}
			</Text>
		</div>
	);
}
