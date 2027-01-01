import { useQuery } from "@tanstack/react-query";
import type {
	BillingCreditRuns,
	CreditRun,
} from "@tedix/api-contract/schemas/billing-credit-runs";
import type { ReactNode } from "react";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	formatCredits,
	useOsFormattingPreferences,
} from "@/lib/format";
import { orpcErrorCode } from "@/lib/orpc-error";
import { creditRunsQueryOptions } from "@/lib/query-options/billing";
import { absoluteTime } from "@/lib/time";

function runName(run: CreditRun): string {
	if (run.title) return run.title;
	if (run.kind === "work") return "Work run";
	if (run.kind === "tedi") return "Tedi run";
	if (run.kind === "chat") return "Chat reply";
	return run.source
		? `Background work: ${run.source.replaceAll("-", " ")}`
		: "Background work";
}

function Time({ at }: { at: string }) {
	return <time dateTime={at}>{absoluteTime(at)}</time>;
}

function RunRow({
	run,
	amount,
	chargedAt,
}: {
	run: CreditRun;
	amount: string;
	chargedAt?: string;
}) {
	const details = [
		run.tedi,
		run.person,
		run.runId && `Run ${run.runId.slice(0, 8)}`,
		run.calls > 1 && `${formatCount(run.calls)} AI calls`,
	].filter(Boolean);
	return (
		<li className="grid gap-x-4 gap-y-1 border-t border-kumo-line py-2 [overflow-wrap:anywhere] sm:grid-cols-[minmax(0,1fr)_auto]">
			<div className="grid min-w-0 content-start gap-1">
				{run.workItemId ? (
					<Link
						variant="record"
						href={`/work/items/${encodeURIComponent(run.workItemId)}`}
					>
						{runName(run)}
					</Link>
				) : (
					<Text>{runName(run)}</Text>
				)}
				{details.length > 0 && (
					<Text tone="secondary">{details.join(" · ")}</Text>
				)}
			</div>
			<div className="grid content-start gap-1 sm:justify-items-end">
				<Text weight="medium" className="tabular-nums">
					{amount}
				</Text>
				<Text tone="secondary">
					Ran <Time at={run.ranAt} />
				</Text>
				{chargedAt && (
					<Text tone="secondary">
						Charged <Time at={chargedAt} />
					</Text>
				)}
			</div>
		</li>
	);
}

function RunList({
	title,
	empty,
	more,
	hasMore,
	children,
}: {
	title: string;
	empty: string;
	more: string;
	hasMore: boolean;
	children: ReactNode[];
}) {
	return (
		<section aria-label={title} className="grid gap-2">
			<h3 className="type-tedix-label">{title}</h3>
			{children.length === 0 ? (
				<Text tone="secondary">{empty}</Text>
			) : (
				<ul>{children}</ul>
			)}
			{hasMore && <Text tone="secondary">{more}</Text>}
		</section>
	);
}

function Runs({ pending, charged }: BillingCreditRuns) {
	return (
		<>
			<RunList
				title="Estimated, waiting for the final cost"
				empty="No estimates are waiting."
				more="Showing the newest runs. Credits used includes every estimate."
				hasMore={pending.hasMore}
			>
				{pending.items.map((run) => (
					<RunRow
						key={`${run.runId}-${run.reportedAt}-${run.ranAt}`}
						run={run}
						amount={`${formatCredits(run.estimatedCredits)} estimated`}
					/>
				))}
			</RunList>
			<RunList
				title="Charged in the last 48 hours"
				empty="No AI runs were charged in the last 48 hours."
				more="Showing the newest charges."
				hasMore={charged.hasMore}
			>
				{charged.items.map((run) => (
					<RunRow
						key={`${run.runId}-${run.chargedAt}-${run.ranAt}`}
						run={run}
						amount={
							run.estimatedCredits === null
								? `${formatCredits(run.chargedCredits)} charged · no estimate recorded`
								: `${formatCount(run.estimatedCredits)} estimated · ${formatCredits(run.chargedCredits)} charged`
						}
						chargedAt={run.chargedAt}
					/>
				))}
			</RunList>
		</>
	);
}

/**
 * The runs behind credits that are still an estimate, and behind recent
 * charges, so a balance that changes later can be traced to what ran. An owner
 * sees the organization's runs, anyone else their own.
 */
export function CreditRuns() {
	useOsFormattingPreferences();
	const runs = useQuery({ ...creditRunsQueryOptions(), staleTime: 30_000 });
	const code = orpcErrorCode(runs.error);
	// The credit balance above already says when there is no billing account.
	if (code === "NOT_FOUND" || code === "FORBIDDEN") return null;
	return (
		<BillingCard
			title={
				runs.data?.scope === "own"
					? "What your AI runs cost"
					: "What AI runs cost"
			}
			description="A finished run counts as an estimate until the provider confirms its cost. Then the balance changes by the difference, even if nothing is running."
			actions={
				<Button
					size="sm"
					variant="outline"
					onClick={() => void runs.refetch()}
					disabled={runs.isFetching}
				>
					{runs.isFetching ? "Refreshing…" : "Refresh"}
				</Button>
			}
			bodyClassName="grid gap-4"
		>
			{runs.isPending ? (
				<BillingCardSkeleton label="Loading runs" />
			) : runs.isError ? (
				<LoadError
					title="Runs could not be loaded"
					error={runs.error}
					onRetry={() => void runs.refetch()}
					retrying={runs.isFetching}
				/>
			) : (
				<Runs {...runs.data} />
			)}
		</BillingCard>
	);
}
