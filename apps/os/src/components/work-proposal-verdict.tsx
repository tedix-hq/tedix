import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	WorkProposalVerdictSchema,
	type WorkProposalVerdictState,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const decisionLabel = {
	accept: "Accepted by Tedix",
	decline: "Declined by Tedix",
	duplicate: "Merged as a duplicate",
	hold: "Held for review",
};

/** A proposal decision recorded in the Work history. */
export function WorkProposalVerdictEventDetails({
	payload,
}: {
	payload?: Record<string, unknown>;
}) {
	const reversed = payload?.reversedVerdict !== undefined;
	const verdict = WorkProposalVerdictSchema.safeParse(
		payload?.proposalVerdict ?? payload?.reversedVerdict,
	);
	if (!verdict.success) return null;
	return (
		<WorkProposalVerdictDetails
			verdict={verdict.data}
			status={reversed ? "reversed" : "current"}
			ownerReason={
				reversed && typeof payload?.reason === "string" ? payload.reason : null
			}
		/>
	);
}

export function WorkProposalVerdictDetails({
	verdict,
	status,
	ownerReason,
}: Pick<WorkProposalVerdictState, "verdict" | "status" | "ownerReason">) {
	const {
		decision,
		reason,
		score,
		decider,
		recommendation,
		checks,
		duplicateOfWorkItemId,
	} = verdict;
	return (
		<div className="space-y-2">
			<Text weight="medium">
				{status === "reversed"
					? "Tedix verdict reversed"
					: decisionLabel[decision]}
			</Text>
			{status === "superseded" ? (
				<Text as="p" tone="secondary">
					A person has since decided this proposal, so this verdict no longer
					applies.
				</Text>
			) : null}
			<Text as="p">
				{reason} {recommendation}
			</Text>
			<Text as="p" tone="secondary">
				{decider === "checks" ? "Fixed checks" : decider}
				{score === null ? "" : ` · ${Math.round(score * 100)}% score`}
			</Text>
			{ownerReason ? <Text as="p">Owner’s reason: {ownerReason}</Text> : null}
			{duplicateOfWorkItemId ? (
				<Link href={`/work/items/${duplicateOfWorkItemId}`}>
					Open original Work
				</Link>
			) : null}
			{checks.length ? (
				<details>
					<summary>Checks</summary>
					<ul className="list-disc space-y-1 pl-5">
						{checks.map((check) => (
							<li key={check}>{check}</li>
						))}
					</ul>
				</details>
			) : null}
		</div>
	);
}

export function ReverseWorkProposalVerdict({
	id,
	version,
}: {
	id: string;
	version: number;
}) {
	const role = useOsOperationalContext().data?.authority?.role;
	const cache = useQueryClient();
	const [editing, setEditing] = useState(false);
	const [reason, setReason] = useState("");
	const reverse = useMutation({
		mutationFn: () =>
			osApi.workItems.reverseProposalVerdict({
				id,
				expectedWorkItemVersion: version,
				reason: reason.trim(),
			}),
		onSuccess: async () => {
			await cache.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			});
			setEditing(false);
			setReason("");
		},
	});
	if (role !== "owner") return null;
	if (!editing)
		return (
			<Button variant="secondary" onClick={() => setEditing(true)}>
				Reverse verdict
			</Button>
		);
	return (
		<form
			className="space-y-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (reason.trim()) reverse.mutate();
			}}
		>
			<label className="grid gap-1">
				Reason for returning this Work to review
				<Input
					value={reason}
					onChange={(event) => setReason(event.target.value)}
					maxLength={2000}
					required
					disabled={reverse.isPending}
				/>
			</label>
			<div className="flex gap-2">
				<Button type="submit" disabled={!reason.trim() || reverse.isPending}>
					Return to review
				</Button>
				<Button
					type="button"
					variant="secondary"
					disabled={reverse.isPending}
					onClick={() => {
						reverse.reset();
						setEditing(false);
					}}
				>
					Cancel
				</Button>
			</div>
			{reverse.isError ? (
				<p role="alert">
					{errorMessage(reverse.error, "The verdict could not be reversed.")}
				</p>
			) : null}
		</form>
	);
}
