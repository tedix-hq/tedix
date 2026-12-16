import { useQuery } from "@tanstack/react-query";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { OfficeReadError } from "@/components/office-read-error";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	workAgentSessionsQueryOptions,
	workOfficeKnocksQueryOptions,
} from "@/lib/query-options/work-operations";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { useOsFormattingPreferences } from "@/lib/format";
import { relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import {
	isActive,
	knocksPerHour,
	sessionsFromKnocks,
	sessionActivity,
} from "@/components/office-knocks";

export function Activity({
	canReadSessions,
	checkingAccess,
}: {
	canReadSessions: boolean;
	checkingAccess: boolean;
}) {
	useOsFormattingPreferences();
	const sessions = useQuery({
		...workAgentSessionsQueryOptions(),
		enabled: canReadSessions,
	});
	const tedis = useQuery({ ...tediRosterQueryOptions(100), retry: false });
	const knocks = useQuery(workOfficeKnocksQueryOptions());
	const now = Date.now();
	const seen = [
		...(sessions.data?.sessions ?? [])
			.filter((session) => session.effectiveState !== "ended")
			.map((session) => ({
				harness: session.harness,
				key: session.sessionKey,
				at:
					session.effectiveState === "working"
						? new Date(now).toISOString()
						: session.lastEventAt,
			})),
		...sessionsFromKnocks(knocks.data?.data ?? []),
	];
	const harnesses = [...new Set(seen.map((entry) => entry.harness))]
		.sort()
		.map((harness) => ({
			harness,
			...sessionActivity(
				seen.filter((entry) => entry.harness === harness),
				now,
			),
		}));
	const hours = knocksPerHour(
		(knocks.data?.data ?? []).map((row) => row.request.requestedAt),
		now,
	);
	const peak = Math.max(1, ...hours);
	const roster = tedis.data?.data ?? [];
	return (
		<Card size="sm" aria-labelledby="office-activity-title">
			<CardHeader className="flex items-center gap-2">
				<CardTitle id="office-activity-title" className="flex-1">
					Live sessions
				</CardTitle>
				{knocks.isError ? (
					<OfficeReadError
						resource="request activity"
						error={knocks.error}
						onRetry={knocks.refetch}
						retrying={knocks.isFetching}
					/>
				) : knocks.isPending ? (
					<Skeleton
						className="h-4 w-24"
						aria-label="Loading request activity"
					/>
				) : (
					<svg
						viewBox="0 0 96 16"
						className="h-4 w-24 text-kumo-brand"
						role="img"
						aria-label={`Requests per hour, last 24 hours: ${hours.reduce((a, b) => a + b, 0)} in all`}
					>
						{hours.map((count, index) => {
							const height = count ? Math.max(2, (count / peak) * 16) : 1;
							return (
								<rect
									key={index}
									x={index * 4}
									y={16 - height}
									width={2.5}
									height={height}
									rx={1}
									fill="currentColor"
									opacity={count ? 1 : 0.25}
								>
									<title>
										{`${count} ${count === 1 ? "request" : "requests"}, ${23 - index === 0 ? "this hour" : `${23 - index}h ago`}`}
									</title>
								</rect>
							);
						})}
					</svg>
				)}
			</CardHeader>
			<CardContent className="grid gap-3">
				<div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
					<Text as="span" role="label" tone="secondary" className="w-14">
						Sessions
					</Text>
					{checkingAccess ? (
						<Skeleton
							className="h-4 w-48"
							aria-label="Checking session access"
						/>
					) : !canReadSessions ? (
						<Text tone="secondary">
							Agent sessions are unavailable for this account.
						</Text>
					) : sessions.isError ? (
						<OfficeReadError
							resource="sessions"
							error={sessions.error}
							onRetry={sessions.refetch}
							retrying={sessions.isFetching}
						/>
					) : sessions.isPending ? (
						<Skeleton className="h-4 w-48" aria-label="Loading sessions" />
					) : !harnesses.length ? (
						<Text tone="secondary">No session activity reported</Text>
					) : (
						harnesses.map(({ harness, active, idle }) => (
							<Text key={harness} as="span" role="body">
								{harness}{" "}
								<Text as="span" role="body" tone="strong" weight="semibold">
									{active}
								</Text>{" "}
								active
								<Text as="span" role="body" tone="secondary">
									{" "}
									/ {idle} idle
								</Text>
							</Text>
						))
					)}
				</div>
				<div className="flex flex-wrap items-center gap-x-6 gap-y-2">
					<Text as="span" role="label" tone="secondary" className="w-14">
						Tedis
					</Text>
					{tedis.isError ? (
						<OfficeReadError
							resource="tedis"
							error={tedis.error}
							onRetry={tedis.refetch}
							retrying={tedis.isFetching}
						/>
					) : tedis.isPending ? (
						<Skeleton className="h-8 w-48" aria-label="Loading tedis" />
					) : roster.length ? (
						<div className="flex flex-wrap gap-1.5">
							{roster.map((tedi) => {
								const name = tedi.displayName || tedi.name;
								const active = isActive(tedi.lastActivityAt, now);
								return (
									<span
										key={tedi.id}
										title={`${name}: ${tedi.lastActivityAt ? `active ${relativeTime(tedi.lastActivityAt)}` : "no activity yet"}`}
									>
										<EntityAvatar
											id={tedi.id}
											name={name}
											image={tedi.avatar}
											kind="tedi"
											className={cn(
												"size-6",
												active ? "ring-2 ring-kumo-brand" : "opacity-40",
											)}
										/>
									</span>
								);
							})}
						</div>
					) : (
						<Text as="span" role="body" tone="secondary">
							No tedis yet.
						</Text>
					)}
				</div>
			</CardContent>
		</Card>
	);
}
