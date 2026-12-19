import { useQuery } from "@tanstack/react-query";
import { Collection, PageGrid } from "@/components/kumo/page";
import { Card, CardContent, CardHeader, CardTitle } from "./kumo/card";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";
import { osQuery } from "@/lib/os-query-options";
import { workRefreshOptions } from "@/lib/work-refresh";
import { absoluteDate } from "@/lib/time";
import { workStatusDetail } from "@/lib/work-display";
import { workHomeMattersThrough } from "@/lib/work-home-overview";
import { useState, type ReactNode } from "react";

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<Card aria-label={title} className="min-w-0">
			<CardHeader>
				<CardTitle>{title}</CardTitle>
			</CardHeader>
			<CardContent className="grid min-w-0 gap-3">{children}</CardContent>
		</Card>
	);
}

function Row({
	href,
	label,
	detail,
}: {
	href: string;
	label: string;
	detail: ReactNode;
}) {
	return (
		<li className="grid gap-1 py-3">
			<Link variant="record" href={href}>
				{label}
			</Link>
			<Text tone="secondary">{detail}</Text>
		</li>
	);
}

/** Each section stays a glance; its link opens the full list. */
const SECTION_ROWS = 5;

const recoveryReason: Record<string, string> = {
	dependencies_blocked: "A dependency is not finished",
	latest_attempt_failed: "The last run failed",
	latest_attempt_expired: "The last run timed out",
	attempt_lease_elapsed: "The run stopped reporting",
};

/** Stuck and this week's Work, shown under Running now. */
export function WorkHomeQueueSections() {
	const [now] = useState(() => new Date());
	const mattersThrough = workHomeMattersThrough(now);
	const readiness = useQuery({
		...osQuery.workItems.listReadinessProjection.queryOptions({
			input: { limit: 50 },
		}),
		...workRefreshOptions,
	});
	const recovery = useQuery({
		...osQuery.workItems.listRecoveryProjection.queryOptions({
			input: { limit: 100 },
		}),
		...workRefreshOptions,
	});
	const matters = useQuery({
		...osQuery.workItems.list.queryOptions({
			input: {
				disposition: "accepted",
				mattersThrough,
				limit: 50,
			},
		}),
		...workRefreshOptions,
	});

	const stuck = new Map<
		string,
		{ id: string; title: string; reason: string }
	>();
	for (const row of readiness.data?.data ?? []) {
		// Running work and work waiting for its start date are not stuck.
		if (
			row.readiness.ready ||
			row.readiness.state === "already_running" ||
			row.readiness.state === "landed_verifying" ||
			row.readiness.state === "not_before"
		)
			continue;
		stuck.set(row.workItem.id, {
			id: row.workItem.id,
			title: row.workItem.title,
			reason:
				row.readiness.reasons[0]?.detail ??
				"Readiness could not be established",
		});
	}
	for (const row of recovery.data?.data ?? []) {
		if (stuck.has(row.id)) continue;
		stuck.set(row.id, {
			id: row.id,
			title: row.title,
			reason:
				row.signals
					.map((signal) =>
						signal === "dispatch_held"
							? row.dispatchHoldReason?.trim()
								? `The runner stopped: ${row.dispatchHoldReason.trim()}`
								: "The runner stopped"
							: recoveryReason[signal],
					)
					.filter((reason): reason is string => Boolean(reason))
					.join(" · ") || "Needs attention",
		});
	}
	const stuckFailed = readiness.isError || recovery.isError;

	return (
		<PageGrid className="items-start">
			<Section title="Stuck">
				{stuckFailed && (
					<WorkReadFailure
						title="Stuck Work unavailable"
						error={readiness.error ?? recovery.error}
						onRetry={() => {
							void Promise.all([readiness.refetch(), recovery.refetch()]);
						}}
						retrying={readiness.isFetching || recovery.isFetching}
					/>
				)}
				{stuck.size ? (
					<Collection appearance="inline" aria-label="Stuck Work">
						{[...stuck.values()].slice(0, SECTION_ROWS).map((row) => (
							<Row
								key={row.id}
								href={`/work/items/${encodeURIComponent(row.id)}`}
								label={row.title}
								detail={workStatusDetail(row.reason)}
							/>
						))}
					</Collection>
				) : readiness.isPending || recovery.isPending ? (
					<WorkListSkeleton label="Checking stuck Work" />
				) : stuckFailed ? null : (
					<Text tone="secondary">Nothing is blocked.</Text>
				)}
				{(stuck.size > SECTION_ROWS ||
					readiness.data?.hasMore ||
					recovery.data?.hasMore) && (
					<Link href="/work?tab=in-progress">More stuck work</Link>
				)}
			</Section>

			<Section title="This week">
				<Text tone="secondary">Due soon or high priority.</Text>
				{matters.isError && (
					<WorkReadFailure
						title="This week's Work unavailable"
						error={matters.error}
						onRetry={() => matters.refetch()}
						retrying={matters.isFetching}
					/>
				)}
				{matters.data?.data.length ? (
					<Collection appearance="inline" aria-label="This week's Work">
						{matters.data.data.slice(0, SECTION_ROWS).map((row) => {
							const dueAt = row.deadline ?? row.dueDate;
							const reason = [
								row.priority === "urgent"
									? "Urgent priority"
									: row.priority === "high"
										? "High priority"
										: null,
								dueAt ? `Due ${absoluteDate(dueAt)}` : null,
							]
								.filter(Boolean)
								.join(" · ");
							return (
								<Row
									key={row.id}
									href={`/work/items/${encodeURIComponent(row.id)}`}
									label={row.title}
									detail={reason}
								/>
							);
						})}
					</Collection>
				) : matters.isPending ? (
					<WorkListSkeleton label="Checking this week's Work" />
				) : matters.isError ? null : (
					<Text tone="secondary">
						Nothing is due within seven days or marked high or critical
						priority.
					</Text>
				)}
				{((matters.data?.data.length ?? 0) > SECTION_ROWS ||
					matters.data?.pagination.hasMore) && (
					<Link href="/work?tab=planned&status=accepted">
						All accepted work
					</Link>
				)}
			</Section>
		</PageGrid>
	);
}
