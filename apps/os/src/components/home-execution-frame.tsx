import type { HomeRunDetail } from "@tedix/api-contract/schemas/kernel-runs";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { RunStatusChip } from "@/components/chat-cards";
import { delegationFromRun } from "@/components/chat-delegation-data";
import { DelegationStatusChip } from "@/components/delegation-status";
import { safeText } from "@/components/home-execution-detail-data";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { formatUsd, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime } from "@/lib/time";
import { useCreditShare } from "@/lib/use-credit-share";

export const UNNAMED_TEDI = "Tedi";

export function executionTitle(
	branchId?: string,
	tediName?: string | null,
): string {
	if (tediName) return `Run by ${tediName}`;
	return branchId ? "Agent run" : "Home run";
}

/** The route's pending state: the page's header as a skeleton, never a spinner. */
export function HomeExecutionPending() {
	return (
		<DetailLayout
			width="lg"
			back={<PageBack render={<Link href="/chat" />}>Chat</PageBack>}
			isPending
		/>
	);
}

/** The run's page: back link, heading with status and facts, and a '⋯' menu. */
export function HomeExecutionFrame({
	run,
	title,
	tabs,
	summary,
	children,
}: {
	run: HomeRunDetail;
	title: string;
	tabs?: React.ReactNode;
	summary?: React.ReactNode;
	children?: React.ReactNode;
}) {
	useOsFormattingPreferences();
	const chargeShare = useCreditShare(run.settledCharge?.credits);
	const workItemId = safeText(asRecord(run.metadata)?.workItemId);
	const delegation = delegationFromRun(run);
	return (
		<DetailLayout
			width="lg"
			back={
				<PageBack
					render={<Link href={`/chat?conversation=${run.conversationId}`} />}
				>
					Conversation
				</PageBack>
			}
			title={title}
			status={
				delegation && run.status !== "partial" ? (
					<DelegationStatusChip work={delegation} />
				) : (
					<RunStatusChip status={run.status} />
				)
			}
			meta={
				<>
					<li>
						Started{" "}
						<strong>
							{run.startedAt ? absoluteTime(run.startedAt) : "not recorded"}
						</strong>
					</li>
					{run.completedAt ? (
						<li>
							Finished <strong>{absoluteTime(run.completedAt)}</strong>
						</li>
					) : null}
					{chargeShare ? (
						<li>
							Agent used{" "}
							<strong>{chargeShare.label} of this month&apos;s credits</strong>
						</li>
					) : null}
					{run.usage?.costUsd != null ? (
						<li>
							Home cost <strong>{formatUsd(run.usage.costUsd)}</strong>
						</li>
					) : null}
				</>
			}
			menuLabel="More run actions"
			menu={
				<>
					<DropdownMenuLinkItem
						render={<Link href={`/chat?conversation=${run.conversationId}`} />}
					>
						Open conversation
					</DropdownMenuLinkItem>
					{workItemId ? (
						<DropdownMenuLinkItem
							render={<Link href={`/work/items/${workItemId}`} />}
						>
							Open task
						</DropdownMenuLinkItem>
					) : null}
					<DropdownMenuItem
						onClick={() =>
							void copyText(run.id).then((copied) =>
								copied
									? toast.success("Run ID copied")
									: toast.warning("Copy it by hand; the clipboard is blocked"),
							)
						}
					>
						Copy run ID
					</DropdownMenuItem>
				</>
			}
			tabs={tabs}
			summary={summary}
			summaryLabel="Run summary"
		>
			{children}
		</DetailLayout>
	);
}
