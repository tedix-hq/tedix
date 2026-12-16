import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import type { AttemptOutcomeSummaryRowSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import type { WorkVerificationOutcomesResultSchema } from "@tedix/api-contract/schemas/work-item-verification";
import { useMemo, useState } from "react";
import { Link } from "@/components/kumo/link";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import {
	workAttemptOutcomesQueryOptions,
	workFailedAttemptsQueryOptions,
	workVerificationOutcomesQueryOptions,
} from "@/lib/query-options/work";
import { workRefreshOptions } from "@/lib/work-refresh";
import { WorkListSkeleton, WorkReadFailure } from "./work-surface-primitives";

type VerificationRow = z.infer<
	typeof WorkVerificationOutcomesResultSchema
>["rows"][number];
type AttemptRow = z.infer<typeof AttemptOutcomeSummaryRowSchema>;

const WINDOWS = { "7": 7, "30": 30, "90": 90 } as const;
type WindowKey = keyof typeof WINDOWS;
const DAY_MS = 86_400_000;
const FAILURE_LIMIT = 5;

const workItemHref = (id: string) => `/work/items/${encodeURIComponent(id)}`;

/** Passed = completed and not reopened; failed = reopened; blocked = checks that would have held the Work. */
function verificationTotals(rows: readonly VerificationRow[]) {
	const sum = (pick: (row: VerificationRow) => number) =>
		rows.reduce((total, row) => total + pick(row), 0);
	const completed = sum((row) => row.completed);
	const reopened = sum((row) => row.reopened);
	return {
		passed: Math.max(0, completed - reopened),
		failed: reopened,
		blocked: sum((row) => row.wouldBlock),
	};
}

/** Succeeded, failed (failed + rejected) and abandoned (cancelled + expired) Attempts. */
function attemptStrip(rows: readonly AttemptRow[]) {
	const sum = (pick: (row: AttemptRow) => number) =>
		rows.reduce((total, row) => total + pick(row), 0);
	return {
		succeeded: sum((row) => row.succeeded),
		failed: sum((row) => row.failed + row.rejected),
		abandoned: sum((row) => row.cancelled + row.expired),
	};
}

function Counts({ items }: { items: { label: string; value: number }[] }) {
	return (
		<dl className="grid grid-cols-3 gap-3">
			{items.map((item) => (
				<div key={item.label} className="grid min-w-0 gap-0.5">
					<Text as="dt" role="caption" tone="secondary">
						{item.label}
					</Text>
					<Text as="dd" role="label">
						{item.value}
					</Text>
				</div>
			))}
		</dl>
	);
}

/** One window shared by both panels: up to 90 days ending now. */
export function useOutcomeWindow() {
	const [key, setKey] = useState<WindowKey>("7");
	// Truncated to the hour so the query key stays stable between renders.
	const window = useMemo(() => {
		const until = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000;
		return {
			since: new Date(until - WINDOWS[key] * DAY_MS).toISOString(),
			until: new Date(until).toISOString(),
		};
	}, [key]);
	return { key, setKey, window };
}

function WindowSelector({
	value,
	onChange,
}: {
	value: WindowKey;
	onChange: (value: WindowKey) => void;
}) {
	return (
		<SegmentedControl
			ariaLabel="Outcome window"
			value={value}
			onValueChange={onChange}
			options={[
				{ value: "7", label: "7 days" },
				{ value: "30", label: "30 days" },
				{ value: "90", label: "90 days" },
			]}
		/>
	);
}

function VerificationOutcomesPanel({
	window,
}: {
	window: { since: string; until: string };
}) {
	const outcomes = useQuery({
		...workVerificationOutcomesQueryOptions(window),
		...workRefreshOptions,
	});
	const failures = useQuery({
		...workFailedAttemptsQueryOptions(),
		...workRefreshOptions,
	});
	const recent = (failures.data?.data ?? [])
		.filter((row) => (row.attempt.finishedAt ?? "") >= window.since)
		.slice(0, FAILURE_LIMIT);
	const totals = verificationTotals(outcomes.data?.rows ?? []);

	return (
		<section aria-label="Verification outcomes" className="grid min-w-0 gap-2">
			<Text as="h3" role="label">
				Verification outcomes
			</Text>
			{outcomes.isPending ? (
				<WorkListSkeleton rows={2} label="Loading verification outcomes" />
			) : outcomes.isError ? (
				<WorkReadFailure
					title="Verification outcomes could not be loaded"
					error={outcomes.error}
					onRetry={() => outcomes.refetch()}
					retrying={outcomes.isFetching}
				/>
			) : totals.passed + totals.failed + totals.blocked === 0 ? (
				<Text role="body" tone="secondary">
					No verified Work in this window.
				</Text>
			) : (
				<Counts
					items={[
						{ label: "Passed", value: totals.passed },
						{ label: "Failed", value: totals.failed },
						{ label: "Blocked", value: totals.blocked },
					]}
				/>
			)}
			{failures.isError ? (
				<WorkReadFailure
					title="Recent failures could not be loaded"
					error={failures.error}
					onRetry={() => failures.refetch()}
					retrying={failures.isFetching}
				/>
			) : (
				recent.length > 0 && (
					<ul aria-label="Recent failures" className="grid min-w-0 gap-0.5">
						{recent.map((row) => (
							<li key={row.attempt.id} className="min-w-0">
								<Link
									variant="record"
									href={workItemHref(row.workItem.id)}
									className="block max-w-full min-w-0 truncate"
								>
									{row.workItem.title}
								</Link>
							</li>
						))}
					</ul>
				)
			)}
		</section>
	);
}

function AttemptOutcomesPanel({
	window,
}: {
	window: { since: string; until: string };
}) {
	const outcomes = useQuery({
		...workAttemptOutcomesQueryOptions(window),
		...workRefreshOptions,
	});
	const strip = attemptStrip(outcomes.data?.rows ?? []);

	return (
		<section aria-label="Run results" className="grid min-w-0 gap-2">
			<Text as="h3" role="label">
				Run results
			</Text>
			<Text role="caption" tone="secondary">
				How agent runs that finished in this window ended.
			</Text>
			{outcomes.isPending ? (
				<WorkListSkeleton rows={1} label="Loading run results" />
			) : outcomes.isError ? (
				<WorkReadFailure
					title="Run results could not be loaded"
					error={outcomes.error}
					onRetry={() => outcomes.refetch()}
					retrying={outcomes.isFetching}
				/>
			) : strip.succeeded + strip.failed + strip.abandoned === 0 ? (
				<Text role="body" tone="secondary">
					No finished runs in this window.
				</Text>
			) : (
				<Counts
					items={[
						{ label: "Succeeded", value: strip.succeeded },
						{ label: "Failed", value: strip.failed },
						{ label: "Abandoned", value: strip.abandoned },
					]}
				/>
			)}
		</section>
	);
}

/** Both outcome panels under one window selector, for the Work home. */
export function WorkOutcomePanels() {
	const { key, setKey, window } = useOutcomeWindow();
	return (
		<section aria-label="Work outcomes" className="grid min-w-0 gap-3">
			<WindowSelector value={key} onChange={setKey} />
			<VerificationOutcomesPanel window={window} />
			<AttemptOutcomesPanel window={window} />
		</section>
	);
}
