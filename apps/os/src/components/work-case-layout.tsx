import type { WorkCaseDetailSchema } from "@tedix/api-contract/schemas/work-cases";
import type { ReactNode } from "react";
import type { output } from "zod";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PageBack } from "@/components/kumo/page";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { Skeleton } from "@/components/kumo/skeleton";
import { KumoTabs } from "@/components/kumo/tabs";
import { DueDate, StageBadge } from "@/components/work-case-badges";
import { WORK_EPIC_KIND_LABELS, copyLink } from "@/components/work-cases-pages";
import { WorkListSkeleton } from "@/components/work-surface-primitives";
import { formatCount } from "@/lib/format";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { formatAttemptCostUsd } from "@/lib/work-attempt-telemetry";
import { WORK_CASE_TABS, type WorkCaseTab } from "@/lib/work-route-search";
import { OperationActor } from "./work-operations-shared";

type CaseDetail = output<typeof WorkCaseDetailSchema>;

const WORK_CASE_TAB_LABELS = {
	overview: "Overview",
	items: "Work Items",
	comments: "Comments",
} as const satisfies Record<WorkCaseTab, string>;

function CaseBack() {
	return (
		<PageBack render={<OsRouterLink href="/work?tab=planned&plan=groups" />}>
			All work groups
		</PageBack>
	);
}

export function WorkCasePending() {
	return (
		<DetailLayout
			back={<CaseBack />}
			isPending
			summary={<Skeleton className="h-40 w-full rounded-lg" />}
		>
			<WorkListSkeleton label="Loading work group" />
		</DetailLayout>
	);
}

export function WorkCaseFailure({ children }: { children: ReactNode }) {
	return <DetailLayout back={<CaseBack />} error={children} />;
}

export function WorkCaseLayout({
	detail,
	projectName,
	tab,
	onTabChange,
	onMove,
	children,
}: {
	detail: CaseDetail;
	projectName: string | null | undefined;
	tab: WorkCaseTab;
	onTabChange?: (tab: WorkCaseTab) => void;
	onMove?: () => void;
	children: ReactNode;
}) {
	const { workCase: record, runCost, items, notes } = detail;
	const counts: Partial<Record<WorkCaseTab, number>> = {
		items: items.data.length,
		comments: notes.length,
	};
	const tabLabel = (value: WorkCaseTab) => {
		const count = counts[value];
		const more = value === "items" && items.nextCursor;
		return count
			? `${WORK_CASE_TAB_LABELS[value]} ${count}${more ? "+" : ""}`
			: WORK_CASE_TAB_LABELS[value];
	};
	const caseLink = `/work/cases/${record.id}`;
	const costLabel = formatAttemptCostUsd(runCost?.totalUsd);

	return (
		<DetailLayout
			back={<CaseBack />}
			title={record.title}
			description={
				[
					projectName,
					record.kind === "other" ? null : WORK_EPIC_KIND_LABELS[record.kind],
				]
					.filter(Boolean)
					.join(" · ") || undefined
			}
			status={<StageBadge stage={record.stage} />}
			meta={
				record.targetResolutionAt ? (
					<li>
						<DueDate at={record.targetResolutionAt} />
					</li>
				) : null
			}
			menuLabel="More work group actions"
			menu={
				<>
					{onMove ? (
						<DropdownMenuItem onClick={onMove}>
							Move to project
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem
						onClick={() =>
							void copyLink(`${window.location.origin}${caseLink}`)
						}
					>
						Copy link
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => void copyLink(record.id, "Work group ID copied")}
					>
						Copy work group ID
					</DropdownMenuItem>
				</>
			}
			tabs={
				<KumoTabs
					aria-label="Work group sections"
					variant="underline"
					value={tab}
					onValueChange={(value) => onTabChange?.(value as WorkCaseTab)}
					tabs={WORK_CASE_TABS.map((value) => ({
						value,
						label: tabLabel(value),
					}))}
				/>
			}
			summaryLabel="Work group summary"
			summary={
				<DetailFacts>
					<DetailFact label="Owner">
						<OperationActor
							type={record.accountableOwnerType}
							id={record.accountableOwnerId}
						/>
					</DetailFact>
					<DetailFact label="Target date">
						{record.targetResolutionAt ? (
							<time
								dateTime={record.targetResolutionAt}
								title={absoluteTime(record.targetResolutionAt)}
							>
								{absoluteDate(record.targetResolutionAt)}
							</time>
						) : (
							<Text as="span" tone="secondary">
								No target date yet
							</Text>
						)}
					</DetailFact>
					<DetailFact label="Delivery evidence">
						{!record.proofRef ? (
							<Text as="span" tone="secondary">
								No evidence yet
							</Text>
						) : /^https?:\/\//i.test(record.proofRef) ? (
							<Link
								variant="record"
								className="tap-target-y"
								href={record.proofRef}
							>
								{record.proofRef}
							</Link>
						) : (
							record.proofRef
						)}
					</DetailFact>
					{runCost && (
						<DetailFact label="Run cost">
							{costLabel
								? `Estimated cost ${costLabel} across ${formatCount(runCost.runs)} ${runCost.runs === 1 ? "run" : "runs"}`
								: runCost.runs > 0
									? "Estimated cost unavailable"
									: "No runs yet"}
							{runCost.runs > 0 &&
								` · ${formatCount(runCost.unreported)} ${runCost.unreported === 1 ? "run" : "runs"} reported no cost`}
						</DetailFact>
					)}
					<DetailFact label="Project">
						{projectName && record.projectId ? (
							<Link
								variant="record"
								className="tap-target-y"
								href={`/work/projects/${record.projectId}`}
							>
								{projectName}
							</Link>
						) : (
							<Text as="span" tone="secondary">
								No project
							</Text>
						)}
					</DetailFact>
					<DetailFact label="Opened">
						<time
							dateTime={record.openedAt}
							title={absoluteTime(record.openedAt)}
						>
							{absoluteDate(record.openedAt)}
						</time>
					</DetailFact>
					<DetailFact label="ID">
						<CopyableId value={record.id} label="work group ID" />
					</DetailFact>
				</DetailFacts>
			}
		>
			{children}
		</DetailLayout>
	);
}
