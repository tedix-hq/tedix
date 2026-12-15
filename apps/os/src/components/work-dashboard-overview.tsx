import type { WorkLeadTimeSchema } from "@tedix/api-contract/schemas/os-work-dashboard";
import type { WorkListReadinessCountsSchema } from "@tedix/api-contract/schemas/work-readiness";
import type { z } from "zod";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { SectionTitle } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { formatCount } from "@/lib/format";
import type { workDashboardReadyQueryOptions } from "@/lib/query-options/work";
import { formatDateTime, formatDurationMs } from "@/lib/time";
import { workHref } from "@/lib/work-home-search";

export function DashboardHeader({
	scopeName,
	lastReadAt,
	refreshing,
	refreshAll,
}: {
	scopeName: string;
	lastReadAt: number;
	refreshing: boolean;
	refreshAll: () => Promise<unknown>;
}) {
	return (
		<header className="grid gap-1">
			<Text as="h2" role="title">
				{scopeName}
			</Text>
			<div className="flex flex-wrap items-center gap-2">
				<Text tone="secondary" role="caption">
					Live Work, updated every 30 seconds.
					{lastReadAt > 0
						? ` Read at ${formatDateTime(new Date(lastReadAt), { hour: "2-digit", minute: "2-digit" })}.`
						: ""}
				</Text>
				<Button
					variant="secondary"
					size="sm"
					disabled={refreshing}
					onClick={() => void refreshAll()}
				>
					{refreshing ? "Refreshing" : "Refresh"}
				</Button>
			</div>
		</header>
	);
}

export function DashboardSummary({
	ready,
	readyScope,
	agentChoice,
	runningCount,
	stuckCount,
	landedCount,
	epicTotal,
	leadTime,
}: {
	ready:
		| { count: number | undefined; truncated: boolean | undefined }
		| undefined;
	readyScope: NonNullable<Parameters<typeof workDashboardReadyQueryOptions>[0]>;
	agentChoice: string | undefined;
	runningCount: number;
	stuckCount: number;
	landedCount: number;
	epicTotal: number;
	leadTime: z.infer<typeof WorkLeadTimeSchema> | undefined;
}) {
	return (
		<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
			<Tile
				label="Ready to start"
				value={ready?.count}
				note={[agentChoice && "All agents", ready?.truncated && "Partial count"]
					.filter(Boolean)
					.join(" · ")}
				href={workHref({
					tab: "planned",
					status: "accepted",
					readiness: "ready",
					project: readyScope.projectId,
					goal: readyScope.goalId,
					group: readyScope.epicId,
				})}
			/>
			<Tile label="Running now" value={runningCount} />
			<Tile label="Stuck" value={stuckCount} tone="warning" />
			<Tile label="Landed, not checked" value={landedCount} />
			<Tile label="Open work groups" value={epicTotal} />
			<Surface className="grid content-start gap-1 p-3">
				<Text role="caption" tone="secondary">
					Lead time
				</Text>
				<Text role="metric">
					{formatDurationMs(leadTime?.thisWeekMs) ?? "—"}
				</Text>
				<Text role="caption" tone="secondary">
					Last 7 days
				</Text>
				<Text role="caption" tone="secondary">
					Previous 7 days · {formatDurationMs(leadTime?.lastWeekMs) ?? "—"}
				</Text>
				<Text role="caption" tone="secondary">
					Median from acceptance to completion
				</Text>
			</Surface>
		</div>
	);
}

export function CapabilityBlockers({
	blockers,
	truncated,
	agentChoice,
	now,
}: {
	blockers: NonNullable<
		z.infer<typeof WorkListReadinessCountsSchema>["capabilityBlockers"]
	>;
	truncated: boolean | undefined;
	agentChoice: string | undefined;
	now: number;
}) {
	return (
		<section aria-labelledby="dash-capability-blockers" className="grid gap-2">
			<SectionTitle id="dash-capability-blockers">
				Capabilities blocking coding Work
			</SectionTitle>
			{(agentChoice || truncated) && (
				<Text role="caption" tone="secondary">
					{agentChoice && "All agents. "}
					{truncated && "Partial results: first 500 accepted items."}
				</Text>
			)}
			{blockers.length === 0 ? (
				<Text role="body" tone="secondary">
					No recorded capability blockers.
				</Text>
			) : (
				<ul className="grid gap-2">
					{blockers.map((group) => (
						<li key={group.capability}>
							<Surface className="grid gap-1 p-3">
								<Text role="label">
									{group.capability} · {formatCount(group.count)}{" "}
									{group.count === 1 ? "item" : "items"}
								</Text>
								<Text role="caption" tone="secondary">
									Oldest recorded wait:{" "}
									{group.oldestWaitSince
										? formatDurationMs(
												Math.max(0, now - Date.parse(group.oldestWaitSince)),
											)
										: "unknown"}
								</Text>
								<Text role="body">{group.grantPath}</Text>
								<Link href={`/work/items/${group.workItemId}`}>
									{group.oldestWaitSince
										? "Open oldest recorded wait"
										: "Open an affected item"}
								</Link>
							</Surface>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function Tile({
	label,
	value,
	tone,
	href,
	note,
}: {
	label: string;
	value: number | undefined;
	tone?: "warning";
	href?: string;
	note?: string;
}) {
	return (
		<Surface className="grid gap-1 p-3">
			<Text role="caption" tone="secondary">
				{href ? <Link href={href}>{label}</Link> : label}
			</Text>
			<Text
				role="metric"
				className={
					tone && value !== undefined && value > 0
						? "text-kumo-warning"
						: undefined
				}
			>
				{value === undefined ? "—" : formatCount(value)}
			</Text>
			{note && (
				<Text role="caption" tone="secondary">
					{note}
				</Text>
			)}
		</Surface>
	);
}
