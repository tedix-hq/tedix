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
			<p>
				<strong>{item.receipt.actorName}</strong> decided: {item.subject}
			</p>
			<p>
				{item.undoneAt
					? isRuntime
						? "Approval cancelled"
						: "Review requested"
					: item.decision}
			</p>
			<p>Why: {item.receipt.reason}</p>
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
				<p role="alert">The decision could not be reopened.</p>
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
			className="space-y-3 p-4"
		>
			<h2 id="decided-for-you-heading" className="text-lg font-semibold">
				Decided for you
			</h2>
			<p>
				Undo opens a review. For runtime approvals it also cancels unused tool
				calls. It does not reverse completed actions or change resolved cards.
			</p>
			<ListState
				query={decisions}
				label="decisions"
				isEmpty={decisions.data?.data.length === 0}
				empty={<p>No delegated decisions yet.</p>}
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
