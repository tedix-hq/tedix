import type { z } from "zod";
import type { DecidedForYouItemSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";

type DecidedItem = z.output<typeof DecidedForYouItemSchema>;

function DecisionRow({ item }: { item: DecidedItem }) {
	const client = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const [reviewId, setReviewId] = useState<string>();
	const reopen = useMutation({
		mutationFn: () =>
			osApi.workInteractions.reopenDelegatedApproval({
				requestId: item.requestId,
				source: item.source,
				undo: true,
			}),
		onSuccess: (request) => {
			setConfirming(false);
			setReviewId(request.id);
			void client.invalidateQueries({
				queryKey: osQuery.workInteractions.key(),
			});
		},
	});
	const isRuntime = item.source === "runtime";
	return (
		<Surface render={<li />} className="space-y-1 p-3">
			<Text as="p">
				<strong className="font-medium">{item.receipt.actorName}</strong>{" "}
				decided: {item.subject}
			</Text>
			<Text as="p">
				{item.undoneAt
					? isRuntime
						? "Approval cancelled"
						: "Review requested"
					: item.decision}
			</Text>
			<Text as="p" tone="secondary">
				Why: {item.receipt.reason}
			</Text>
			<Link
				href={
					isRuntime
						? "/work?tab=needs-you&type=approvals"
						: `/work/interactions/${item.requestId}`
				}
			>
				Decision record
			</Link>
			{reviewId ? (
				<Link href={`/work/interactions/${reviewId}`}>Open review</Link>
			) : (
				<Button
					size="sm"
					loading={!isRuntime && reopen.isPending}
					disabled={Boolean(item.undoneAt)}
					onClick={() => {
						reopen.reset();
						if (isRuntime) setConfirming(true);
						else reopen.mutate();
					}}
				>
					{isRuntime ? "Undo approval" : "Review decision"}
				</Button>
			)}
			{!isRuntime && reopen.isError && (
				<p role="alert" className="type-tedix-body">
					The decision could not be reopened.
				</p>
			)}
			{isRuntime && (
				<ConfirmDialog
					open={confirming}
					onOpenChange={setConfirming}
					title="Undo this approval?"
					description="This cancels the tool calls approved here that have not run yet, and opens a review so you can decide again. It does not reverse actions that already finished."
					confirmLabel="Undo approval"
					pendingLabel="Undoing…"
					retryLabel="Try again"
					destructive
					isPending={reopen.isPending}
					error={reopen.error}
					onConfirm={() => reopen.mutate()}
				/>
			)}
		</Surface>
	);
}

/** Configured inside the Activity app; no separate route or navigation tab. */
export function DecidedForYou() {
	const [before, setBefore] = useState<string>();
	const decisions = useQuery(
		osQuery.workInteractions.listDecidedForYou.queryOptions({
			input: { limit: 25, ...(before ? { before } : {}) },
		}),
	);
	return (
		<section
			aria-labelledby="decided-for-you-heading"
			className="grid min-w-0 gap-2"
		>
			<Text as="h2" id="decided-for-you-heading" role="section">
				Decided for you
			</Text>
			{decisions.data?.data.some(
				(item) => item.source === "runtime" && !item.undoneAt,
			) && (
				<Text as="p" tone="secondary">
					Undo approval cancels actions that haven’t started and opens a review.
					Completed actions stay in place.
				</Text>
			)}
			<ListState
				query={decisions}
				label="decisions"
				isEmpty={decisions.data?.data.length === 0}
				empty={
					<Text as="p" tone="secondary">
						No one has made a decision on your behalf yet.
					</Text>
				}
				rowClassName="h-24"
			>
				<ul className="space-y-3">
					{decisions.data?.data.map((item) => (
						<DecisionRow key={item.id} item={item} />
					))}
				</ul>
			</ListState>
			{before && (
				<Button size="sm" onClick={() => setBefore(undefined)}>
					Newest
				</Button>
			)}
			{decisions.data?.nextBefore && (
				<Button
					size="sm"
					onClick={() => setBefore(decisions.data!.nextBefore!)}
				>
					Older decisions
				</Button>
			)}
		</section>
	);
}
