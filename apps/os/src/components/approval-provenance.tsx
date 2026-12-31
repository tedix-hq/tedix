import { formatDateTime } from "@/lib/time";
import { LoadingArea } from "@/components/loading-area";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
	ApprovalProvenance,
	ApprovalRequest,
} from "@tedix/api-contract/contracts/tedi-approvals";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { CodeBlock } from "@/components/kumo/code";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { plainApprovalTitle } from "@/lib/approval-titles";
import { osQuery } from "@/lib/os-query-options";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

type Cursor = NonNullable<
	ApprovalProvenance["executionReceipts"]["nextCursor"]
>;
type TerminalStatus = Exclude<ApprovalRequest["status"], "pending">;
type Receipt = ApprovalProvenance["executionReceipts"]["records"][number];

const EXECUTION_OUTCOME_LABELS: Record<Receipt["outcome"], string> = {
	succeeded: "Succeeded",
	failed: "Failed",
};
const BASELINE_OUTCOME_LABELS: Record<Receipt["baselineFenceOutcome"], string> =
	{
		matched: "Matched",
		stale: "Stale",
		not_checked: "Not checked",
	};

function statusLabel(status: ApprovalRequest["status"]) {
	// The same word History uses for a request someone took back.
	if (status === "cancelled") return "Withdrawn";
	return status.charAt(0).toUpperCase() + status.slice(1);
}

/** Completed requests remain inspectable when the pending queue is empty. */
export function ApprovalProvenanceHistory() {
	const [open, setOpen] = useState(false);
	return (
		<Collapsible open={open} onOpenChange={setOpen}>
			<CollapsibleDefaultTrigger>
				Past decisions and what ran
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent keepMounted>
				{open ? <ApprovalHistoryRequests /> : null}
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function ApprovalHistoryRequests() {
	const [page, setPage] = useState<{ status: TerminalStatus; offset: number }>({
		status: "approved",
		offset: 0,
	});
	const query = useQuery(
		osQuery.tediApprovals.list.queryOptions({ input: { ...page, limit: 10 } }),
	);
	return (
		<Surface className="mt-2 grid gap-3 p-3">
			<Text as="p" role="body">
				See past requests and what we recorded when each one ran. This history
				is read-only. An approved request may not have run yet.
			</Text>
			<SegmentedControl
				ariaLabel="History status"
				value={page.status}
				options={(
					["approved", "rejected", "cancelled", "expired"] as const
				).map((status) => ({
					value: status,
					label: (
						<span aria-label={`Show ${status} requests`}>
							{statusLabel(status)}
						</span>
					),
				}))}
				onValueChange={(status) => setPage({ status, offset: 0 })}
			/>
			{query.isError ? (
				<LoadError
					title="Approval history unavailable"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
					help="Past requests could not be loaded."
				/>
			) : !query.data ? (
				<LoadingArea className="h-24" label="Loading approval history" />
			) : query.data.data.length === 0 ? (
				<Text as="p" role="body">
					No {statusLabel(page.status).toLowerCase()} requests on this page.
				</Text>
			) : (
				<ol
					className="m-0 grid list-none gap-2 p-0"
					aria-label="Past requests for approval"
				>
					{query.data.data.map((approval) => (
						<Surface
							key={approval.id}
							render={<li />}
							className="grid gap-2 p-2"
						>
							<Text as="strong" role="body">
								{sanitizeUntrustedText(
									plainApprovalTitle(approval.description, approval.payload),
								)}
							</Text>
							<Badge variant="outline">{statusLabel(approval.status)}</Badge>
							<ApprovalProvenanceDisclosure approvalRequestId={approval.id} />
						</Surface>
					))}
				</ol>
			)}
			<Surface
				className="flex gap-2"
				role="group"
				aria-label="Approval history pages"
			>
				<Button
					variant="outline"
					disabled={query.isFetching || page.offset === 0}
					onClick={() =>
						setPage((previous) => ({
							...previous,
							offset: Math.max(0, previous.offset - 10),
						}))
					}
				>
					Previous requests
				</Button>
				<Button
					variant="outline"
					disabled={
						query.isFetching || query.isError || !query.data?.pagination.hasMore
					}
					onClick={() =>
						setPage((previous) => ({
							...previous,
							offset: previous.offset + 10,
						}))
					}
				>
					Next requests
				</Button>
			</Surface>
		</Surface>
	);
}

/** Opening the disclosure mounts the read; an untouched manifest fetches no history. */
export function ApprovalProvenanceDisclosure({
	approvalRequestId,
}: {
	approvalRequestId: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Collapsible open={open} onOpenChange={setOpen}>
			<CollapsibleDefaultTrigger>Observed execution</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent keepMounted>
				{open ? (
					<ApprovalProvenanceDetails approvalRequestId={approvalRequestId} />
				) : null}
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}

function ApprovalProvenanceDetails({
	approvalRequestId,
}: {
	approvalRequestId: string;
}) {
	const [receiptCursors, setReceiptCursors] = useState<(Cursor | undefined)[]>([
		undefined,
	]);
	const query = useQuery(
		osQuery.tediApprovals.getProvenance.queryOptions({
			input: {
				approvalRequestId,
				executionReceipts: { limit: 10, cursor: receiptCursors.at(-1) },
			},
		}),
	);
	if (query.isError)
		return (
			<LoadError
				title="Provenance unavailable"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
				help="Execution history could not be loaded."
				className="mt-2"
			/>
		);
	if (!query.data)
		return (
			<LoadingArea className="h-16" label="Loading provenance" size="base" />
		);
	const { executionReceipts } = query.data;
	return (
		<Surface className="mt-2 grid gap-3 p-3">
			<Text as="strong" role="body">
				Observed execution
			</Text>
			{executionReceipts.records.length === 0 ? (
				<Text as="p" role="body">
					We have no record that this ran yet. Approving a request does not mean
					it ran.
				</Text>
			) : (
				executionReceipts.records.map((record) => (
					<Surface key={record.id} className="grid gap-2 p-2">
						<Badge variant="outline">
							{EXECUTION_OUTCOME_LABELS[record.outcome]}
						</Badge>
						<Text as="p" role="body">
							Executed {formatDateTime(new Date(record.executedAt))} · Baseline:{" "}
							{BASELINE_OUTCOME_LABELS[record.baselineFenceOutcome]}
						</Text>
						<Collapsible>
							<CollapsibleDefaultTrigger>Raw record</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<CodeBlock
									lang="json"
									showCopyButton
									code={JSON.stringify(record, null, 2)}
									className="max-h-80 overflow-auto"
								/>
							</CollapsibleDefaultContent>
						</Collapsible>
					</Surface>
				))
			)}
			<Surface
				className="flex gap-2"
				role="group"
				aria-label="Execution history pages"
			>
				<Button
					variant="outline"
					disabled={query.isFetching || receiptCursors.length === 1}
					onClick={() => setReceiptCursors((previous) => previous.slice(0, -1))}
				>
					Earlier runs
				</Button>
				<Button
					variant="outline"
					disabled={query.isFetching || !executionReceipts.nextCursor}
					onClick={() => {
						if (executionReceipts.nextCursor)
							setReceiptCursors((previous) => [
								...previous,
								executionReceipts.nextCursor!,
							]);
					}}
				>
					Later runs
				</Button>
			</Surface>
		</Surface>
	);
}
