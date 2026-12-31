import { ArrowCounterClockwise } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { HistoryEntry } from "@/components/activity-history-entry";
import { ApprovalInputsList } from "@/components/approval-inputs-list";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

export function HistoryRow({
	entry,
	canRetry,
}: {
	entry: HistoryEntry;
	canRetry: boolean;
}) {
	const title = sanitizeUntrustedText(entry.title);
	const context = [entry.who, entry.where && `in ${entry.where}`]
		.filter(Boolean)
		.join(" ");
	const queryClient = useQueryClient();
	const retry = useMutation({
		mutationFn: (id: string) => osApi.tediApprovals.retryExecution({ id }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const dismiss = useMutation({
		mutationFn: (id: string) => osApi.tediApprovals.dismissExecution({ id }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const failure = retry.error ?? dismiss.error;
	return (
		<li className="grid min-w-0 gap-1 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
			<div className="flex min-w-0 items-start gap-2">
				<span className="line-clamp-2 min-w-0 flex-1 font-medium text-kumo-default type-tedix-control">
					{title}
				</span>
				<Badge className="shrink-0" variant={entry.status.tone}>
					{entry.status.label}
				</Badge>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-kumo-subtle type-tedix-label">
				{context ? (
					<span className="min-w-0 break-words">
						{sanitizeUntrustedText(context)}
					</span>
				) : null}
				{entry.decidedBy ? null : (
					<time dateTime={entry.at} title={absoluteTime(entry.at)}>
						{relativeTime(entry.at)}
					</time>
				)}
				{entry.href ? (
					<Link className="ml-auto" href={entry.href.to}>
						{entry.href.label}
					</Link>
				) : null}
			</div>
			{entry.decidedBy ? (
				<Text as="p" className="m-0 break-words" role="label" tone="secondary">
					{sanitizeUntrustedText(entry.decidedBy)}
					{" · "}
					<time dateTime={entry.at}>{absoluteTime(entry.at)}</time>
				</Text>
			) : null}
			{entry.how ? (
				<Text as="p" className="m-0 break-words" role="label" tone="secondary">
					{sanitizeUntrustedText(entry.how)}
				</Text>
			) : null}
			{entry.inputs?.length ? (
				<Collapsible>
					<CollapsibleDefaultTrigger className="w-fit text-kumo-subtle">
						What was asked
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ApprovalInputsList inputs={entry.inputs} />
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
			{(entry.retry || entry.dismiss) && canRetry ? (
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{entry.retry ? (
						<Button
							disabled={retry.isPending || dismiss.isPending}
							icon={<ArrowCounterClockwise size={14} />}
							onClick={() => retry.mutate(entry.retry!.approvalId)}
							size="sm"
							variant="secondary"
						>
							{retry.isPending ? "Retrying…" : "Try again"}
						</Button>
					) : null}
					{entry.dismiss ? (
						<Button
							disabled={retry.isPending || dismiss.isPending}
							onClick={() => dismiss.mutate(entry.dismiss!.approvalId)}
							size="sm"
							variant="ghost"
						>
							{dismiss.isPending
								? entry.dismiss.label === "Stop"
									? "Stopping…"
									: "Dismissing…"
								: (entry.dismiss.label ?? "Dismiss")}
						</Button>
					) : null}
					{failure ? (
						<Text as="span" className="min-w-0" role="label" tone="error">
							{sanitizeUntrustedText(errorMessage(failure))}
						</Text>
					) : null}
				</div>
			) : null}
		</li>
	);
}
