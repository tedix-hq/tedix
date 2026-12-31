import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { installedAppQueryOptions } from "@/lib/query-options/workspace-apps";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { whenIdle } from "@/lib/when-idle";
import { unreadListQueryOptions } from "@/lib/workspace-unread";
import { HOME_UPDATES_ENTRY, homeUpdateGroups } from "./home-updates-model";
import type { useNeedsYouList } from "./use-needs-you-list";

const WorkspaceAppRenderer = lazy(() =>
	import("./workspace-app-renderer").then((module) => ({
		default: module.WorkspaceAppRenderer,
	})),
);

type NeedsYou = ReturnType<typeof useNeedsYouList>;
type Visit = { since: number; at: number };

function lastVisit(key: string) {
	try {
		const timestamp = Number(localStorage.getItem(key));
		return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : 0;
	} catch {
		return 0;
	}
}

export function HomeUpdates({ needsYou }: { needsYou: NeedsYou }) {
	const organizationId = useOsOperationalContext().data?.organization.id;
	const viewerId = useQuery(userProfileQueryOptions()).data?.id;
	if (!viewerId || !organizationId) return null;
	const visitKey = `tedix.home.visit.v1:${JSON.stringify([organizationId, viewerId])}`;
	return <HomeVisit key={visitKey} visitKey={visitKey} needsYou={needsYou} />;
}

function HomeVisit({
	visitKey,
	needsYou,
}: {
	visitKey: string;
	needsYou: NeedsYou;
}) {
	const [visit, setVisit] = useState<Visit>();
	useEffect(() => {
		const open = () => {
			if (document.hidden) return;
			setVisit({ since: lastVisit(visitKey), at: Date.now() });
		};
		const cancel = whenIdle(open);
		const onVisibility = () => {
			cancel();
			open();
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			cancel();
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [visitKey]);
	return visit ? (
		<HomeVisitUpdates
			key={visit.at}
			visit={visit}
			visitKey={visitKey}
			needsYou={needsYou}
		/>
	) : null;
}

function HomeVisitUpdates({
	visit,
	visitKey,
	needsYou,
}: {
	visit: Visit;
	visitKey: string;
	needsYou: NeedsYou;
}) {
	const news = useQuery({
		...unreadListQueryOptions(),
		enabled: Boolean(visit.since),
	});
	const queueSettled = !needsYou.loading && !needsYou.settling;
	const groups =
		visit.since && news.isFetchedAfterMount && queueSettled
			? homeUpdateGroups(needsYou.rows, news.data, visit.since, visit.at)
			: [];
	const config = useQuery({
		...installedAppQueryOptions(HOME_UPDATES_ENTRY, true),
		enabled: groups.length > 0,
	});
	const manifest = config.data?.items[0]?.currentRevision.manifest ?? {
		entry: HOME_UPDATES_ENTRY,
		capabilities: [],
	};
	const ready =
		queueSettled &&
		needsYou.ready &&
		!needsYou.failed &&
		!needsYou.partial &&
		!needsYou.chatsPartial &&
		news.isSuccess &&
		news.isFetchedAfterMount &&
		!news.isFetching;
	const remember = useCallback(() => {
		// Save the start of the visit after rendering, so later arrivals are
		// still eligible next time and a hidden tab never marks anything seen.
		if (document.hidden || (visit.since && !ready)) return;
		try {
			if (visit.at > lastVisit(visitKey))
				localStorage.setItem(visitKey, String(visit.at));
		} catch {
			// Without storage this browser cannot remember a previous visit.
		}
	}, [ready, visit, visitKey]);

	const show = groups.length > 0 && manifest.config?.enabled !== false;
	useEffect(() => (show ? undefined : remember()), [remember, show]);
	if (!show || config.isPending) return null;
	return (
		<Suspense fallback={null}>
			<WorkspaceAppRenderer
				manifest={manifest}
				homeUpdates={{
					groups,
					partial: Boolean(
						news.isError ||
						news.data?.partial ||
						needsYou.partial ||
						needsYou.failed ||
						needsYou.more,
					),
					onShown: remember,
				}}
			/>
		</Suspense>
	);
}
