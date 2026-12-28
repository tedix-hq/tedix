import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	ApprovalRequest,
	ProvisionalOutcome,
} from "@tedix/api-contract/contracts/tedi-approvals";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import {
	provisionalOutcomesQueryOptions,
	provisionalPromotionRequestsQueryOptions,
} from "@/lib/query-options/approvals";
import { relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

const STATE_LABEL: Record<ProvisionalOutcome["state"], string> = {
	provisional: "Not applied",
	promoted: "Promoted",
	rolled_back: "Rolled back",
};

const KIND_LABEL: Record<ProvisionalOutcome["kind"], string> = {
	draft: "Draft",
	configuration_proposal: "Configuration proposal",
};

/** The newest promotion request recorded for each provisional outcome. */
function promotionRequestsByOutcome(
	requests: readonly ApprovalRequest[],
): Map<string, ApprovalRequest> {
	const byOutcome = new Map<string, ApprovalRequest>();
	for (const request of requests) {
		const outcomeId = request.payload.provisionalOutcomeId;
		if (typeof outcomeId !== "string") continue;
		const seen = byOutcome.get(outcomeId);
		if (!seen || seen.createdAt < request.createdAt)
			byOutcome.set(outcomeId, request);
	}
	return byOutcome;
}

/**
 * Drafts and configuration proposals a tedi recorded without applying them.
 * A person promotes one after its promotion request is approved, and can
 * roll a promoted one back with a reason.
 */
export function ProvisionalOutcomes({
	canChange,
	tediNames,
}: {
	canChange: boolean;
	tediNames: Record<string, string>;
}) {
	const outcomes = useQuery(provisionalOutcomesQueryOptions());
	const requests = useQuery(provisionalPromotionRequestsQueryOptions());
	const byOutcome = promotionRequestsByOutcome(requests.data?.data ?? []);
	const rows = outcomes.data?.data ?? [];
	const needsApproval = rows.some((row) => row.state === "provisional");
	return (
		<section aria-label="Provisional outcomes" className="grid gap-2">
			<Text as="h3" className="m-0" role="label">
				Provisional outcomes
			</Text>
			<Text as="p" className="m-0" role="body" tone="secondary">
				Drafts and proposals agents saved without applying them. Promote one
				once its request is approved; roll back a promoted one if it was wrong.
			</Text>
			{needsApproval && requests.isError && (
				<LoadError
					title="Promotion requests could not be loaded"
					error={requests.error}
					onRetry={() => void requests.refetch()}
					retrying={requests.isFetching}
				/>
			)}
			{needsApproval && requests.isPending && (
				<p role="status">Checking promotion requests…</p>
			)}
			{outcomes.isPending ? (
				<p role="status">Loading provisional outcomes…</p>
			) : outcomes.isError ? (
				<LoadError
					title="Provisional outcomes could not be loaded"
					error={outcomes.error}
					onRetry={() => void outcomes.refetch()}
					retrying={outcomes.isFetching}
					help="The list is unavailable; nothing was changed."
				/>
			) : rows.length === 0 ? (
				<Text as="p" className="m-0" role="body" tone="secondary">
					No provisional outcomes yet.
				</Text>
			) : (
				<ol
					aria-label="Provisional outcome list"
					className="m-0 grid list-none gap-2 p-0"
				>
					{rows.map((outcome) => (
						<ProvisionalOutcomeRow
							canChange={canChange}
							key={outcome.id}
							outcome={outcome}
							promotionRequest={
								requests.isSuccess ? byOutcome.get(outcome.id) : null
							}
							tediName={tediNames[outcome.tediId]}
						/>
					))}
				</ol>
			)}
		</section>
	);
}

function ProvisionalOutcomeRow({
	outcome,
	promotionRequest,
	tediName,
	canChange,
}: {
	outcome: ProvisionalOutcome;
	promotionRequest?: ApprovalRequest | null;
	tediName?: string;
	canChange: boolean;
}) {
	const client = useQueryClient();
	const [rollingBack, setRollingBack] = useState(false);
	const [reason, setReason] = useState("");
	const title = sanitizeUntrustedText(outcome.title);
	const refresh = () =>
		client.invalidateQueries({ queryKey: osQueryKeys.approvals() });
	const promote = useMutation({
		mutationFn: (approvalRequestId: string) =>
			osApi.tediApprovals.promoteProvisionalOutcome({
				id: outcome.id,
				approvalRequestId,
			}),
		onSuccess: () => toast.success(`Promoted ${title}`),
		onError: (error) =>
			toast.error("Promotion failed", {
				description: errorMessage(
					error,
					"Check your connection and try again.",
				),
			}),
		onSettled: refresh,
	});
	const rollback = useMutation({
		mutationFn: (why: string) =>
			osApi.tediApprovals.rollbackProvisionalOutcome({
				id: outcome.id,
				reason: why,
			}),
		onSuccess: () => {
			setRollingBack(false);
			setReason("");
			toast.message(`Rolled back ${title}`);
		},
		onError: (error) =>
			toast.error("Rollback failed", {
				description: errorMessage(
					error,
					"Check your connection and try again.",
				),
			}),
		onSettled: refresh,
	});
	const busy = promote.isPending || rollback.isPending;
	const approvedRequest =
		promotionRequest?.status === "approved" ? promotionRequest : undefined;
	return (
		<Surface className="grid gap-2 p-3" render={<li />}>
			<div className="flex flex-wrap items-center gap-2">
				<Text as="strong" role="body">
					{title}
				</Text>
				<Badge variant="outline">{KIND_LABEL[outcome.kind]}</Badge>
				<Badge variant={outcome.state === "promoted" ? "secondary" : "outline"}>
					{STATE_LABEL[outcome.state]}
				</Badge>
			</div>
			<Text as="p" className="m-0" role="label" tone="secondary">
				{tediName ? `${sanitizeUntrustedText(tediName)} · ` : ""}
				saved {relativeTime(outcome.createdAt)}
				{outcome.state === "promoted" && outcome.promotedAt
					? ` · promoted ${relativeTime(outcome.promotedAt)}`
					: ""}
				{outcome.state === "rolled_back" && outcome.rolledBackAt
					? ` · rolled back ${relativeTime(outcome.rolledBackAt)}`
					: ""}
			</Text>
			{outcome.state === "rolled_back" && outcome.rollbackReason ? (
				<Text as="p" className="m-0" role="body" tone="secondary">
					Reason: {sanitizeUntrustedText(outcome.rollbackReason)}
				</Text>
			) : null}
			{outcome.state === "provisional" ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						disabled={!canChange || !approvedRequest || busy}
						onClick={() =>
							approvedRequest && promote.mutate(approvedRequest.id)
						}
						size="sm"
					>
						Promote
					</Button>
					{promotionRequest !== null && !approvedRequest ? (
						<Text as="p" className="m-0" role="label" tone="secondary">
							{promotionRequest?.status === "pending"
								? "Approve its promotion request above to promote it."
								: "No active promotion request was found."}
						</Text>
					) : null}
				</div>
			) : null}
			{outcome.state === "promoted" && canChange ? (
				rollingBack ? (
					<form
						className="grid gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							const why = reason.trim();
							if (why) rollback.mutate(why);
						}}
					>
						<Textarea
							aria-label="Why roll this back"
							maxLength={2000}
							onChange={(event) => setReason(event.target.value)}
							placeholder="Why roll this back?"
							rows={2}
							value={reason}
						/>
						<div className="flex flex-wrap gap-2">
							<Button
								disabled={busy || !reason.trim()}
								size="sm"
								type="submit"
								variant="destructive"
							>
								Confirm roll back
							</Button>
							<Button
								disabled={busy}
								onClick={() => setRollingBack(false)}
								size="sm"
								variant="ghost"
							>
								Cancel
							</Button>
						</div>
					</form>
				) : (
					<div>
						<Button
							disabled={busy}
							onClick={() => setRollingBack(true)}
							size="sm"
							variant="secondary"
						>
							Roll back
						</Button>
					</div>
				)
			) : null}
		</Surface>
	);
}
