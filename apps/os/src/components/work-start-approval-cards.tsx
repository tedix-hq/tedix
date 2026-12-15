import { Check, X } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { workSchedulerQueryOptions } from "@/lib/query-options/work-operations";
import { absoluteTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { expiryLabel } from "./approval-expiry";
import { MutationError } from "./work-operations-shared";

export type WorkStartRow = Awaited<
	ReturnType<typeof osApi.workApprovals.listInbox>
>["data"][number];

function useWorkStartDecision() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({
			proposalId,
			version,
			decision,
		}: {
			proposalId: string;
			version: number;
			decision: "approved" | "rejected";
			workItemId: string;
		}) =>
			osApi.workApprovals.decide({
				proposalId,
				expectedProposalVersion: version,
				decision,
				rationale:
					decision === "approved" ? "Approved in Work." : "Rejected in Work.",
			}),
		onSuccess: async (_value, variables) => {
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workApprovals() }),
				client.invalidateQueries({
					queryKey: workItemReadinessQueryOptions(variables.workItemId)
						.queryKey,
				}),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
			]);
		},
	});
}

export function WorkStartCards({
	rows,
	focusProposalId,
}: {
	rows: readonly WorkStartRow[];
	focusProposalId?: string;
}) {
	const decide = useWorkStartDecision();
	return (
		<PageSection aria-labelledby="work-start-title">
			<SectionTitle id="work-start-title">Work waiting to start</SectionTitle>
			<Collection aria-labelledby="work-start-title">
				{rows.map(({ proposal, workItem }) => {
					const focused = focusProposalId === proposal.id;
					return (
						<li
							className="grid gap-3 p-4 data-focused-approval:ring-2 data-focused-approval:ring-inset data-focused-approval:ring-kumo-brand"
							data-approval-card=""
							data-focused-approval={focused ? "true" : undefined}
							key={proposal.id}
						>
							<SectionActions>
								<Badge variant="secondary">Waiting for approval</Badge>
								<Badge
									title={`Expires ${absoluteTime(proposal.expiresAt)}`}
									variant="outline"
								>
									<time dateTime={proposal.expiresAt}>
										{expiryLabel(proposal.expiresAt)}
									</time>
								</Badge>
							</SectionActions>
							<div className="grid min-w-0 gap-1">
								<Text
									as="h3"
									className="m-0 break-words"
									role="body"
									tone="strong"
								>
									Start{" "}
									{workItem ? (
										<Link variant="record" href={`/work/items/${workItem.id}`}>
											{workItem.title}
										</Link>
									) : (
										"a Work Item"
									)}
								</Text>
								<Text
									as="p"
									className="m-0 break-words"
									role="label"
									tone="secondary"
								>
									{sanitizeUntrustedText(proposal.requestRationale)}
								</Text>
							</div>
							<Text as="p" className="m-0" role="body">
								<span className="text-kumo-subtle">If you approve: </span>
								the Work Item may start with the scope it asked for.
							</Text>
							<SectionActions>
								<Button
									disabled={decide.isPending}
									icon={<Check size={14} />}
									onClick={() =>
										decide.mutate({
											proposalId: proposal.id,
											version: proposal.version,
											decision: "approved",
											workItemId: proposal.workItemId,
										})
									}
								>
									Approve
								</Button>
								<Button
									disabled={decide.isPending}
									icon={<X size={14} />}
									onClick={() =>
										decide.mutate({
											proposalId: proposal.id,
											version: proposal.version,
											decision: "rejected",
											workItemId: proposal.workItemId,
										})
									}
									variant="secondary"
								>
									Reject
								</Button>
							</SectionActions>
							<Collapsible>
								<CollapsibleDefaultTrigger className="w-fit text-kumo-subtle">
									Details
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									<CodeBlock
										className="mt-2 max-h-64 overflow-auto"
										code={JSON.stringify(
											{
												action: proposal.action,
												authority: proposal.authorityKey,
												proposal: proposal.proposal,
											},
											null,
											2,
										)}
										lang="json"
										showCopyButton
									/>
								</CollapsibleDefaultContent>
							</Collapsible>
						</li>
					);
				})}
			</Collection>
			{decide.isSuccess ? (
				<div role="status">
					<Text as="p" className="m-0" role="body">
						{decide.variables?.decision === "approved"
							? "Approved. The Work Item can start."
							: "Rejected. The Work Item stays waiting."}
					</Text>
				</div>
			) : null}
			<MutationError error={decide.error} />
		</PageSection>
	);
}
