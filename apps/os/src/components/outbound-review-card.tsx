import { OS_COPY } from "@/shared/os-copy";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import type {
	DecisionCardAction,
	DecisionCardFeedback,
	WorkDecisionCardProps,
} from "@/components/decision-card-types";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	outboundIsPending,
	reviewedOutbound,
	type OutboundRecord,
	OutboundActionSchema,
} from "@tedix/api-contract/schemas/outbound";
import { useCopyText } from "@/hooks/use-copy-text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { workAttentionQueryFilter } from "@/lib/query-options/work-operations";
import { ChatMarkdown } from "@/components/chat-markdown";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";

export type OutboundReviewCardProps = {
	record: OutboundRecord;
	presentation?: DecisionCardPresentation;
} & Pick<WorkDecisionCardProps, "autoFocus" | "onNext" | "onPrevious">;

export function OutboundReviewCard({
	record,
	presentation,
	...navigation
}: OutboundReviewCardProps) {
	const client = useQueryClient();
	const shownAt = useRef(Date.now());
	const state = record.outbound;
	const outcome = useQuery({
		...osQuery.workInteractions.outbound.checkOutcome.queryOptions({
			input: { workItemId: record.workItemId },
		}),
		enabled: state.status === "sent" && !!state.connectionInstanceId,
		staleTime: 60000,
	});
	const roster = useQuery(tediRosterQueryOptions(100));
	const reviewer = roster.data?.data.find(
		(tedi) => tedi.id === state.reviewerTediId,
	);
	const reviewerName =
		reviewer?.displayName || reviewer?.name || "Your reviewer tedi";
	const [recipient, setRecipient] = useState(state.draft.recipient);
	const [subject, setSubject] = useState(state.draft.subject);
	const [account, setAccount] = useState<string | null>(null);
	const { copied, copy } = useCopyText();
	const connections = useQuery({
		...osQuery.workInteractions.outbound.accounts.queryOptions({
			input: state.draft.from ? { from: state.draft.from } : {},
		}),
		enabled: state.draft.channel === "email",
	});
	const ready = reviewedOutbound(state);
	const pending = outboundIsPending(state.status);
	const expired =
		pending &&
		!!state.stageExpiresAt &&
		Date.parse(state.stageExpiresAt) <= Date.now();
	const open = pending && !expired;
	const accounts = connections.data ?? [];
	const authorInbox =
		!state.draft.from && state.author.type === "tedi"
			? "Authoring tedi’s inbox"
			: null;
	const senderMailbox =
		state.sender === "author_inbox"
			? "the authoring tedi’s inbox"
			: "your Gmail account";
	const actions: DecisionCardAction[] = open
		? [
				...(state.draft.channel === "email"
					? [
							{
								id: "approve_send",
								label: "Send",
								intent: "approve" as const,
								disabled: !ready,
								confirm: `Send this email to ${state.draft.recipient} from ${state.draft.from ?? "the selected account"}?`,
								confirmDisabled:
									!account ||
									(account === "author_inbox"
										? !authorInbox
										: !accounts.some((row) => row.id === account)),
								confirmContent: (
									<div className="grid gap-3">
										<Select value={account} onValueChange={setAccount}>
											<SelectTrigger aria-label="Sender">
												<SelectValue placeholder="Choose a sender">
													{account === "author_inbox"
														? authorInbox
														: accounts.find(
																(connection) => connection.id === account,
															)?.label}
												</SelectValue>
											</SelectTrigger>
											<SelectContent>
												{authorInbox && (
													<SelectItem value="author_inbox">
														{authorInbox}
													</SelectItem>
												)}
												{accounts.map((connection) => (
													<SelectItem key={connection.id} value={connection.id}>
														{connection.label}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
										{connections.isError ? (
											<LoadError
												title="Your Gmail connections could not be loaded."
												onRetry={connections.refetch}
												retrying={connections.isFetching}
											/>
										) : connections.isPending ? (
											<p role="status">Loading your Gmail connections…</p>
										) : !accounts.length && !authorInbox ? (
											<p>
												{state.draft.from
													? `No connected Gmail account could verify ${state.draft.from}. Check Send mail as in Gmail settings and allow Tedix to compose email.`
													: "Connect Gmail and allow Tedix to write emails to send from here."}
											</p>
										) : null}
										<Link href="/account/connections">
											Manage your Gmail connection
										</Link>
									</div>
								),
							},
						]
					: []),
				{
					id: "approve_manual",
					label: "Approve, I'll send",
					intent: state.draft.channel !== "email" ? "approve" : undefined,
					disabled: !ready,
				},
				{ id: "reject", label: "No / Not needed", intent: "reject" },
			]
		: [];
	const decide = async (feedback: DecisionCardFeedback) => {
		const action = OutboundActionSchema.parse(feedback.action);
		const refresh = () =>
			Promise.all([
				client.invalidateQueries({
					queryKey: osQuery.workInteractions.key({ type: "query" }),
				}),
				client.invalidateQueries({
					queryKey: osQuery.workItems.key(),
				}),
				client.invalidateQueries({ queryKey: osQuery.learningFeedback.key() }),
				client.invalidateQueries(workAttentionQueryFilter(), {
					cancelRefetch: false,
				}),
			]);
		// A refused Gmail send reopens the card at a newer version; reload it either way.
		const result = await osApi.workInteractions.outbound
			.act({
				workItemId: record.workItemId,
				expectedVersion: record.version,
				action,
				elapsedMs: Math.min(
					86400000,
					Math.max(0, Date.now() - shownAt.current),
				),
				...(action === "edit"
					? {
							draft: {
								...state.draft,
								body: feedback.body,
								recipient: recipient.trim(),
								subject: subject.trim(),
							},
						}
					: {}),
				...([feedback.reason, feedback.feedback].some(Boolean)
					? {
							feedback: [feedback.reason, feedback.feedback]
								.filter(Boolean)
								.join("\n"),
						}
					: {}),
				...(action === "approve_send" && account
					? account === "author_inbox"
						? { sender: "author_inbox" as const }
						: { connectionInstanceId: account }
					: {}),
			})
			.catch(async (error: unknown) => {
				await refresh();
				throw error;
			});
		await refresh();
		if (result.outbound.status === "send_unknown")
			throw new Error(
				"We could not confirm delivery. Check the sending mailbox; sending is paused so it is not sent twice.",
			);
		return result;
	};
	return (
		<div className="grid gap-3">
			<WorkDecisionCard
				kind="outbound"
				revisionTarget={
					record.requestVersion
						? { requestId: state.interactionId, version: record.requestVersion }
						: undefined
				}
				title={presentation?.title ?? (state.draft.subject || record.title)}
				askedBy={reviewerName}
				at={state.review?.reviewedAt}
				body={state.draft.body}
				content={
					<div className="grid gap-3">
						<p className="text-kumo-subtle">
							{state.draft.channel}
							{state.draft.from && ` · From ${state.draft.from}`} · To{" "}
							{state.draft.recipient}
						</p>
						<ChatMarkdown content={state.draft.body} preserveLineBreaks />
						{presentation && (
							<p className="fd-recommendation">{presentation.recommendation}</p>
						)}
						{expired ? (
							<p>This draft expired before it was sent.</p>
						) : open && ready ? (
							<p className="text-kumo-subtle">Ready for your review</p>
						) : open ? (
							<p className="text-kumo-subtle">
								{reviewerName} is checking this draft before you approve it.
							</p>
						) : null}
						{open && state.stageExpiresAt && (
							<p>
								Waiting in Decisions until {absoluteTime(state.stageExpiresAt)}.
							</p>
						)}
						{state.status === "rejected" ? (
							<p>Rejected. This draft will not be sent.</p>
						) : state.status === "approved_manual" ? (
							<p>
								Approved for you to send yourself. Tedix cannot tell whether it
								was sent.
							</p>
						) : state.status === "sent" ? (
							<p>
								{outcome.data?.status === "replied"
									? OS_COPY.learning.replied
									: `Sent through ${senderMailbox}.`}
							</p>
						) : state.status === "send_unknown" ||
						  state.status === "sending" ? (
							<p>
								Check {senderMailbox} to see whether this was sent; sending is
								paused so it is not sent twice.
							</p>
						) : null}
					</div>
				}
				why={
					<div className="grid gap-3">
						{presentation && (
							<ChatMarkdown content={state.draft.body} preserveLineBreaks />
						)}
						<p>Why this draft, and where the facts came from</p>
						<ChatMarkdown content={state.draft.reasoning} />
						{state.review ? (
							<>
								<ChatMarkdown content={state.review.notes} />
								<p>Tone: {state.review.voice}</p>
								<p>Facts checked: {state.review.grounding}</p>
								<p>Risks: {state.review.risks}</p>
							</>
						) : null}
						{state.draft.sources.map((source, index) => (
							<p key={`${source.uri}:${index}`}>
								{source.fact} · {source.uri}
							</p>
						))}
						{state.draft.risks.map((risk) => (
							<p key={risk}>{risk}</p>
						))}
						{state.providerReceipt ? (
							<p>Message ID: {state.providerReceipt}</p>
						) : null}
						<Link href={`/work/items/${record.workItemId}`}>Open the task</Link>
					</div>
				}
				actions={actions}
				disabled={!open}
				onDecision={decide}
				{...navigation}
				feedbackAction={{ id: "feedback", label: "Send feedback" }}
				editAction={{
					id: "edit",
					label: "Save for review",
					disabled: !recipient.trim(),
				}}
				hasEdits={
					recipient !== state.draft.recipient || subject !== state.draft.subject
				}
				editContent={
					<>
						<Input
							aria-label="Recipient"
							value={recipient}
							onChange={(event) => setRecipient(event.target.value)}
						/>
						<Input
							aria-label="Subject"
							value={subject}
							onChange={(event) => setSubject(event.target.value)}
						/>
						<p className="text-kumo-subtle">
							Save your changes to have them checked again. Then send or
							approve.
						</p>
					</>
				}
			/>
			<div className="flex flex-wrap items-center gap-3">
				{state.draft.providerDraftUrl ? (
					<Link
						href={state.draft.providerDraftUrl}
						target="_blank"
						rel="noopener noreferrer"
					>
						Open {state.draft.channel === "email" ? "Gmail draft" : "draft"}
					</Link>
				) : null}
				<Button
					variant="ghost"
					onClick={async () => {
						if (!(await copy(state.draft.body)))
							toast.warning("Copy the text by hand; the clipboard is blocked");
					}}
				>
					{copied ? "Copied" : "Copy text"}
				</Button>
			</div>
			{state.draft.providerDraftUrl && state.draftRevision > 1 ? (
				<Text as="p" role="body" tone="secondary">
					The linked draft still has the first wording. Copy the reviewed text
					above, and check the recipient and subject before you send from there.
				</Text>
			) : null}
		</div>
	);
}
