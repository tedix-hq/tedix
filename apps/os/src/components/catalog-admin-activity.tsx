import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { humanize, sentenceCase } from "@/lib/format";
import {
	catalogRecentChangesQueryOptions,
	catalogSyncLogsQueryOptions,
} from "@/lib/query-options/apps";
import { relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

function Message({ children }: { children: React.ReactNode }) {
	return (
		<Text as="p" role="label" tone="secondary" className="m-0">
			{children}
		</Text>
	);
}

function counts(log: {
	appsDiscovered: number | null;
	appsUpdated: number | null;
	appsRemoved: number | null;
	appsFailed: number | null;
}) {
	return [
		`${log.appsDiscovered ?? 0} found`,
		`${log.appsUpdated ?? 0} updated`,
		`${log.appsRemoved ?? 0} removed`,
		`${log.appsFailed ?? 0} failed`,
	].join(" · ");
}

function RecentChanges() {
	const query = useQuery(catalogRecentChangesQueryOptions());
	const rows = query.data?.changes ?? [];
	return (
		<section
			aria-labelledby="catalog-recent-changes-heading"
			aria-busy={query.isPending}
			className="mt-4"
		>
			<Text as="h3" id="catalog-recent-changes-heading" weight="semibold">
				Recent changes
			</Text>
			{query.isError ? (
				<LoadError
					title="Recent changes could not be loaded"
					onRetry={() => query.refetch()}
					retrying={query.isFetching}
				/>
			) : query.isPending ? (
				<ListSkeleton />
			) : rows.length === 0 ? (
				<Message>No catalog changes recorded yet.</Message>
			) : (
				<Collection appearance="inline" aria-label="Recent catalog changes">
					{rows.map((change) => (
						<li
							key={change.id}
							className="flex min-w-0 items-start justify-between gap-2 py-2"
						>
							<div className="min-w-0">
								<Text as="code" role="label" tone="mono">
									{change.catalogAppId}
									{change.fieldName ? ` · ${change.fieldName}` : ""}
								</Text>
								<Text
									as="p"
									role="caption"
									tone="secondary"
									className="m-0 [overflow-wrap:anywhere]"
								>
									{relativeTime(change.detectedAt)}
									{change.versionAfter
										? ` · ${change.versionBefore ?? "none"} → ${change.versionAfter}`
										: ""}
								</Text>
							</div>
							<Badge variant="outline">{sentenceCase(change.changeType)}</Badge>
						</li>
					))}
				</Collection>
			)}
		</section>
	);
}

function SyncRuns() {
	const query = useQuery(catalogSyncLogsQueryOptions());
	const rows = query.data?.logs ?? [];
	return (
		<section
			aria-labelledby="catalog-sync-runs-heading"
			aria-busy={query.isPending}
			className="mt-4"
		>
			<Text as="h3" id="catalog-sync-runs-heading" weight="semibold">
				Sync runs
			</Text>
			{query.isError ? (
				<LoadError
					title="Sync runs could not be loaded"
					onRetry={() => query.refetch()}
					retrying={query.isFetching}
				/>
			) : query.isPending ? (
				<ListSkeleton />
			) : rows.length === 0 ? (
				<Message>No sync runs recorded yet.</Message>
			) : (
				<Collection appearance="inline" aria-label="Recent sync runs">
					{rows.map((log) => (
						<li
							key={log.id}
							className="flex min-w-0 items-start justify-between gap-2 py-2"
						>
							<div className="min-w-0">
								<Text as="span" role="label">
									{log.syncType === "r2" ? "R2" : sentenceCase(log.syncType)}
									{log.source ? ` · ${humanize(log.source)}` : ""}
								</Text>
								<Text as="p" role="caption" tone="secondary" className="m-0">
									{relativeTime(log.startedAt)} · {counts(log)}
								</Text>
								{log.error ? (
									<Text
										as="p"
										role="caption"
										tone="secondary"
										className="m-0 [overflow-wrap:anywhere]"
									>
										{log.error}
									</Text>
								) : null}
							</div>
							<Badge variant={log.error ? "error" : "outline"}>
								{sentenceCase(log.status ?? "unknown")}
							</Badge>
						</li>
					))}
				</Collection>
			)}
		</section>
	);
}

/** Platform-admin only: the catalog pipeline's change feed and sync history. */
export function CatalogAdminActivity() {
	const authority = useOsOperationalContext();
	const allowed =
		authority.data?.authority.permissions.includes("platform:admin") ?? false;
	if (!allowed) return null;
	return (
		<>
			<RecentChanges />
			<SyncRuns />
		</>
	);
}
