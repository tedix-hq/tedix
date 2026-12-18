import { WorkItemRelations } from "@/components/work-item-relations";
import { WorkListSkeleton } from "@/components/work-surface-primitives";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Skeleton } from "@/components/kumo/skeleton";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { WORK_ITEM_TABS, type WorkItemTab } from "@/lib/work-route-search";
import { WorkActorAvatar } from "@/components/work-actor-avatar";
import { workActorReference } from "@/lib/work-actor";
import { WorkExecutorChoice } from "@/components/work-dispatch-app";
import {
	type GetWorkItemResult,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-item-detail";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useQuery } from "@tanstack/react-query";
import * as z from "zod";
import { WorkItemDescription } from "@/components/work-item-description";
import { WorkItemSources } from "@/components/work-item-sources";
import {
	commentEditedAt,
	WorkItemCommentBody,
} from "@/components/work-item-comment-body";
import { WorkItemCommentComposer } from "@/components/work-item-comment-composer";
import { WorkRequestCheck } from "@/components/work-request-check";
import { WorkItemEscalatedReviewDecision } from "@/components/work-item-escalated-review";
import { WorkItemRunSection } from "@/components/work-item-run-section";
import { WorkItemRulesSection } from "@/components/work-item-rules-section";
import { WorkItemSpecificationEditor } from "@/components/work-item-specification-editor";
import { WorkItemOwnerEditor } from "@/components/work-item-owner-editor";
import { OS_COPY } from "@/shared/os-copy";
import { isLiveAttempt } from "@/lib/work-check-state";
import {
	plainWorkText,
	workChecklist,
	workDate,
	workDue,
	workReminders,
} from "@/lib/work-detail";
import { Link } from "@/components/kumo/link";
import { Badge } from "@/components/kumo/badge";
import { LoadError } from "@/components/kumo/alert";
import { DetailUnavailable } from "@/components/detail-unavailable";
import {
	Collection,
	PageBack,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { useWorkItemWebMcpTools } from "@/components/work-item-webmcp-tools";
import { WorkRoutingHistory } from "@/components/routing-history";
import {
	ReverseWorkProposalVerdict,
	WorkProposalVerdictDetails,
} from "@/components/work-proposal-verdict";
import { usePushConversation } from "@/lib/use-push-conversation";
import { useOsFormattingPreferences, sentenceCase } from "@/lib/format";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	workItemAttemptsQueryOptions,
	workItemChildrenQueryOptions,
	workItemCommentsQueryOptions,
	workItemDetailQueryOptions,
	workItemEventsQueryOptions,
	workItemEvidenceQueryOptions,
	workItemReadinessQueryOptions,
	workProposalVerdictQueryOptions,
} from "@/lib/query-options/work";
import { absoluteTime, relativeTime } from "@/lib/time";
import { useDocumentTitle } from "@/lib/use-document-title";
import { workPrincipalTooltip } from "@/lib/work-display";
import {
	PageControls,
	useCursorPaging,
	useWorkPrincipalNames,
} from "./work-operations-shared";
import {
	WorkRunsLedger,
	WorkEvidenceLedger,
	WorkHistory,
} from "./work-item-ledgers";
import {
	dispositionVariant,
	workOwnerName,
	type PrincipalNames,
	WorkItemStatusSummary,
	WorkItemCheckLine,
	WorkItemAcceptance,
	WorkItemLaneRetry,
	WorkItemApprovalRequest,
	WorkItemCompletion,
} from "./work-item-status";
import {
	attemptOutcomeLabel,
	WorkRecordedOutcome,
	WorkItemRoutingMode,
} from "./work-item-attempts";

const WORK_LIST_HREF = "/work?tab=planned";

function WorkItemBack() {
	return <PageBack render={<Link href={WORK_LIST_HREF} />}>All work</PageBack>;
}

const WORK_ITEM_TAB_LABELS: Record<WorkItemTab, string> = {
	overview: "Overview",
	runs: "Runs",
	activity: "Activity",
	evidence: "Evidence",
	children: "Children",
};

/** The route's pending frame: the detail layout's skeleton, never a spinner. */
export function WorkItemPending() {
	return (
		<DetailLayout
			back={<WorkItemBack />}
			isPending
			tabs={
				<div
					aria-hidden
					className="flex gap-4 border-kumo-hairline border-b pb-2"
				>
					{WORK_ITEM_TABS.map((tab) => (
						<Skeleton key={tab} className="h-5 w-16" />
					))}
				</div>
			}
			summary={<Skeleton className="h-64 w-full rounded-lg" />}
		>
			<WorkListSkeleton rows={4} label="Loading Work Item" />
		</DetailLayout>
	);
}

/** Key facts beside every tab: what a person checks before acting. */
function WorkItemFacts({
	item,
	detail,
	principalNames,
	nextStep,
	latestAttempt,
}: {
	item: WorkItem;
	detail: GetWorkItemResult;
	principalNames: PrincipalNames;
	nextStep: string;
	latestAttempt?: {
		id: string;
		attemptNumber: number;
		outcome: string | null;
		runtimeState: string;
	};
}) {
	const parent = useQuery({
		...workItemDetailQueryOptions(item.parentWorkItemId ?? ""),
		enabled: Boolean(item.parentWorkItemId),
	}).data?.workItem;
	const doneWhen = item.acceptanceContract?.doneLooksLike;
	const dueOn = item.deadline || item.dueDate;
	const reminders = workReminders(item.metadata, item.description ?? "");
	const executor = item.executorId
		? workPrincipalTooltip(
				item.executorType ?? "",
				item.executorId,
				principalNames,
			)
		: OS_COPY.work.unassigned;
	return (
		<DetailFacts>
			<DetailFact label="Done when">
				{doneWhen ? (
					<span className="line-clamp-6" title={doneWhen}>
						{doneWhen}
					</span>
				) : (
					<Text as="span" tone="secondary">
						Not described yet
					</Text>
				)}
			</DetailFact>
			<DetailFact label={OS_COPY.work.owner}>
				{workOwnerName(
					item.accountableOwnerType,
					item.accountableOwnerId,
					principalNames,
				)}
				<WorkItemOwnerEditor key={`${item.id}:${item.version}`} item={item} />
			</DetailFact>
			<DetailFact label="Runs on">{executor}</DetailFact>
			<DetailFact label={OS_COPY.work.project}>
				{detail.project ? (
					<Link href={`/work/projects/${detail.project.id}`}>
						{detail.project.name}
					</Link>
				) : (
					OS_COPY.work.noProject
				)}
			</DetailFact>
			<DetailFact label="Parent">
				{item.parentWorkItemId ? (
					<Link href={`/work/items/${item.parentWorkItemId}`}>
						{parent ? plainWorkText(parent.title) : "Parent item"}
					</Link>
				) : (
					<Text as="span" tone="secondary">
						No parent item
					</Text>
				)}
			</DetailFact>
			{detail.epics?.length ? (
				<DetailFact label="Work groups">
					<span className="flex flex-wrap gap-x-3 gap-y-1">
						{detail.epics.map((epic) => (
							<Link key={epic.id} href={`/work/cases/${epic.id}`}>
								{epic.title}
							</Link>
						))}
					</span>
				</DetailFact>
			) : null}
			<DetailFact label={OS_COPY.work.due}>
				{dueOn ? (
					<time dateTime={dueOn}>
						{workDate(dueOn)} · {workDue(dueOn)}
					</time>
				) : (
					OS_COPY.work.noDue
				)}
			</DetailFact>
			<DetailFact label={OS_COPY.work.nextStep}>
				<span className="line-clamp-4">{plainWorkText(nextStep)}</span>
			</DetailFact>
			{reminders.length ? (
				<DetailFact label={OS_COPY.work.reminders}>
					{reminders.join(" · ")}
				</DetailFact>
			) : null}
			<DetailFact label="Work Item ID">
				<CopyableId value={item.id} label="Work Item ID" />
			</DetailFact>
			<DetailFact label="Latest run">
				{latestAttempt ? (
					<span className="grid min-w-0">
						<span>
							Run {latestAttempt.attemptNumber} ·{" "}
							{attemptOutcomeLabel(latestAttempt)}
						</span>
						<CopyableId value={latestAttempt.id} label="Attempt ID" />
					</span>
				) : (
					<Text as="span" tone="secondary">
						No run recorded yet
					</Text>
				)}
			</DetailFact>
		</DetailFacts>
	);
}

/** Copies the Work item's link or ID from its '⋯' menu. */
function useCopyWithToast() {
	return async (value: string, done: string) => {
		if (await copyText(value)) toast.success(done);
		else toast.warning("Copy it by hand; the clipboard is blocked");
	};
}

export function WorkItemPage({
	itemId,
	focusAttemptId,
	focusFilePath,
	tab: requestedTab,
	onTabChange,
}: {
	itemId: string;
	focusAttemptId?: string;
	focusFilePath?: string;
	tab?: WorkItemTab;
	onTabChange?: (tab: WorkItemTab) => void;
}) {
	useOsFormattingPreferences();
	const visibilityRef = usePushConversation<HTMLElement>(`work-item:${itemId}`);
	const attemptPaging = useCursorPaging<{ at: string; id: string }>();
	const evidencePaging = useCursorPaging<{ at: string; id: string }>();
	const commentPaging = useCursorPaging<{ at: string; id: string }>();
	const detail = useQuery(workItemDetailQueryOptions(itemId));
	const olderComments = useQuery(
		workItemCommentsQueryOptions(itemId, commentPaging.cursor),
	);
	const commentPage = commentPaging.cursor ? olderComments.data : detail.data;
	const readiness = useQuery(workItemReadinessQueryOptions(itemId));
	const attempts = useQuery(
		workItemAttemptsQueryOptions(itemId, attemptPaging.cursor),
	);
	const evidence = useQuery(
		workItemEvidenceQueryOptions(itemId, evidencePaging.cursor),
	);
	const events = useQuery(workItemEventsQueryOptions(itemId));
	const children = useQuery(workItemChildrenQueryOptions(itemId));
	const proposalVerdict = useQuery(workProposalVerdictQueryOptions(itemId));
	const copy = useCopyWithToast();
	const item = detail.data?.workItem;
	const canComplete =
		item?.disposition === "accepted" && detail.data?.canComplete === true;
	const principalNames = useWorkPrincipalNames(item?.orgId);
	const latestAttempts = useQuery(workItemAttemptsQueryOptions(itemId));
	const latestAttempt = latestAttempts.data?.data[0];
	const hasActiveAttempt = isLiveAttempt(latestAttempt);
	const operatorRole = useOsOperationalContext().data?.authority?.role;
	const canUndoFiling =
		(operatorRole === "owner" || operatorRole === "admin") &&
		item != null &&
		item.disposition !== "completed" &&
		item.disposition !== "cancelled" &&
		!hasActiveAttempt &&
		!(attempts.data?.data ?? []).some((attempt) => isLiveAttempt(attempt));
	const isCheckItem = item?.metadata?.reviewStep === "check";
	const awaitsApproval =
		Boolean(item?.handedInAt) && item?.reviewPolicy === "approval";
	// Agents complete landed Work through its Check; a person completes a Check
	// only when no run is live. Work handed in for a person's approval always
	// offers that person the approval.
	const agentsComplete =
		!isCheckItem &&
		!awaitsApproval &&
		(latestAttempt?.outcome === "landed_unverified" ||
			(item ? workCompletionNeedsCheckNote(item) : false));
	// A link to one run opens Runs; otherwise the page opens on Overview.
	const tab: WorkItemTab =
		requestedTab ?? (focusAttemptId ? "runs" : "overview");
	useDocumentTitle(item ? `${item.title} · Work` : "Work Item");
	useWorkItemWebMcpTools(itemId);
	// Ledger failures must not prevent the task itself from appearing.
	if (detail.isPending) return <WorkItemPending />;
	if (detail.isError || !item)
		return (
			<DetailLayout
				back={<WorkItemBack />}
				error={<DetailUnavailable resource="Work Item" error={detail.error} />}
			/>
		);
	// With the checklist done, the next step is whatever the run panel says.
	const runNextStep = isLiveAttempt(latestAttempt)
		? "Wait for the run in progress to finish"
		: latestAttempt?.outcome === "landed_unverified"
			? "Verify the accepted Work outcome"
			: undefined;
	const checklistUpdates =
		detail.data?.checklistStates?.map((workChecklist) => ({
			metadata: { workChecklist },
		})) ?? detail.data?.comments;
	const nextStep =
		workChecklist(item.description ?? "", checklistUpdates).find(
			(task) => !task.checked,
		)?.text ??
		runNextStep ??
		OS_COPY.work.noNextStep;
	const primaryAction =
		item.disposition === "proposed" ? (
			<WorkItemAcceptance item={item} />
		) : canComplete && !hasActiveAttempt && !agentsComplete ? (
			<WorkItemCompletion
				key={awaitsApproval ? `${item.id}:${item.version}` : item.id}
				itemId={item.id}
				requiresNote={workCompletionNeedsCheckNote(item)}
				handInVersion={awaitsApproval ? item.version : undefined}
			/>
		) : null;
	const updated = item.updatedAt ?? item.createdAt;
	const counts: Partial<Record<WorkItemTab, number>> = {
		runs: attempts.data?.data.length,
		evidence: evidence.data?.data.length,
		activity: detail.data?.commentCount ?? detail.data?.comments.length,
		children: children.data?.data.length,
	};
	const tabLabel = (value: WorkItemTab) => {
		const count = counts[value];
		// A page of the ledger shows "+" when more pages follow.
		const more =
			(value === "runs" && attempts.data?.nextCursor) ||
			(value === "evidence" && evidence.data?.nextCursor);
		return count
			? `${WORK_ITEM_TAB_LABELS[value]} ${count}${more ? "+" : ""}`
			: WORK_ITEM_TAB_LABELS[value];
	};
	return (
		<DetailLayout
			ref={visibilityRef}
			back={<WorkItemBack />}
			title={plainWorkText(item.title)}
			description={OS_COPY.work.kinds[item.workKind]}
			status={
				<Badge variant={dispositionVariant(item.disposition)}>
					{OS_COPY.work.dispositions[item.disposition]}
				</Badge>
			}
			meta={
				<>
					<li>{sentenceCase(item.priority)} priority</li>
					<li>
						Updated{" "}
						<time dateTime={updated} title={absoluteTime(updated)}>
							{relativeTime(updated)}
						</time>
					</li>
				</>
			}
			actions={primaryAction}
			menuLabel="More Work Item actions"
			menu={
				<>
					<DropdownMenuItem
						onClick={() =>
							void copy(
								`${window.location.origin}/work/items/${item.id}`,
								"Link copied",
							)
						}
					>
						{OS_COPY.work.copyLink}
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => void copy(item.id, "Work Item ID copied")}
					>
						Copy Work Item ID
					</DropdownMenuItem>
				</>
			}
			tabs={
				<KumoTabs
					aria-label="Work Item sections"
					variant="underline"
					value={tab}
					onValueChange={(value) => onTabChange?.(value as WorkItemTab)}
					tabs={WORK_ITEM_TABS.map((value) => ({
						value,
						label: tabLabel(value),
					}))}
				/>
			}
			summary={
				detail.data ? (
					<WorkItemFacts
						item={item}
						detail={detail.data}
						principalNames={principalNames}
						nextStep={nextStep}
						latestAttempt={latestAttempt}
					/>
				) : null
			}
			summaryLabel="Work Item summary"
		>
			{tab === "overview" ? (
				<>
					<WorkItemStatusSummary
						showStatus={false}
						disposition={item.disposition}
						accountableOwnerType={item.accountableOwnerType}
						accountableOwnerId={item.accountableOwnerId}
						principalNames={principalNames}
						readiness={readiness.data}
						requirements={item}
						needsExecutor={
							item.workKind === "coding" &&
							!item.executorId &&
							item.dispatchState !== "held"
						}
						readyForRunner={
							item.executorType === "external_agent" &&
							item.dispatchState === "ready"
						}
						laneRetryAction={
							readiness.data?.laneRetry ? (
								<WorkItemLaneRetry
									key={readiness.data.laneRetry.attemptId}
									itemId={item.id}
									retry={readiness.data.laneRetry}
									ownerId={
										item.accountableOwnerType === "user"
											? item.accountableOwnerId
											: undefined
									}
								/>
							) : null
						}
						approvalAction={<WorkItemApprovalRequest itemId={item.id} />}
						checkLine={<WorkItemCheckLine item={item} />}
						escalatedReviewAction={
							detail.data?.canDecideEscalatedReview ? (
								<WorkItemEscalatedReviewDecision
									key={`${item.id}:${item.version}`}
									itemId={item.id}
								/>
							) : null
						}
						latestRunOutcome={latestAttempt?.outcome ?? null}
						attemptState={
							latestAttempts.data?.data.find(
								(a) =>
									a.runtimeState === "running" || a.runtimeState === "retrying",
							)?.runtimeState
						}
					/>
					{proposalVerdict.data && (
						<PageSection aria-label="Proposal decision">
							<SectionHeader>
								<SectionHeading>
									<SectionTitle>Proposal decision</SectionTitle>
								</SectionHeading>
							</SectionHeader>
							<div className="grid gap-3">
								<WorkProposalVerdictDetails
									verdict={proposalVerdict.data.verdict}
									status={proposalVerdict.data.status}
									ownerReason={proposalVerdict.data.ownerReason}
								/>
								{/* The server applies the same rule the reversal API enforces. */}
								{proposalVerdict.data.reversible && (
									<ReverseWorkProposalVerdict
										key={proposalVerdict.data.workItemVersion}
										id={item.id}
										version={proposalVerdict.data.workItemVersion}
									/>
								)}
							</div>
						</PageSection>
					)}
					{item.disposition === "completed" ? (
						<WorkRecordedOutcome
							attempt={latestAttempt}
							pending={latestAttempts.isPending}
							error={latestAttempts.error}
							onRetry={() => latestAttempts.refetch({ cancelRefetch: false })}
							retrying={latestAttempts.isFetching}
						/>
					) : null}
					{item.description ? (
						<PageSection aria-label={OS_COPY.work.description}>
							<SectionHeader>
								<SectionHeading>
									<SectionTitle>{OS_COPY.work.description}</SectionTitle>
								</SectionHeading>
							</SectionHeader>
							<WorkItemDescription
								item={item}
								comments={checklistUpdates ?? []}
							/>
						</PageSection>
					) : null}
					<WorkExecutorChoice item={item} />
					<WorkItemSpecificationEditor
						key={`${item.id}:${item.version}`}
						item={item}
					/>
					<WorkItemRulesSection itemId={item.id} />
					{detail.data?.canRequestCheck ? (
						<WorkRequestCheck key={`check:${item.id}`} itemId={item.id} />
					) : null}
					<PageSection aria-label="Sources">
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>Sources</SectionTitle>
							</SectionHeading>
						</SectionHeader>
						<WorkItemSources itemId={item.id} />
					</PageSection>
				</>
			) : tab === "runs" ? (
				<>
					<WorkItemRunSection
						key={item.id}
						itemId={item.id}
						names={principalNames}
						focusAttemptId={focusAttemptId}
						focusFilePath={focusFilePath}
					/>
					<WorkItemRoutingMode key={`mode:${item.id}`} itemId={item.id} />
					<WorkRunsLedger
						workItemId={item.id}
						attempts={attempts.data?.data ?? []}
						error={attempts.error}
						onRetry={() => attempts.refetch({ cancelRefetch: false })}
						retrying={attempts.isFetching}
						controls={
							<PageControls
								hasPrevious={attemptPaging.hasPrevious}
								hasNext={Boolean(attempts.data?.nextCursor)}
								onPrevious={attemptPaging.reset}
								onBack={attemptPaging.previous}
								onNext={() => {
									if (attempts.data?.nextCursor)
										attemptPaging.next(attempts.data.nextCursor);
								}}
							/>
						}
						principalNames={principalNames}
						repositoryWorkspaceId={
							z.uuid().safeParse(item.provenance?.workspaceId).data
						}
						focusAttemptId={focusAttemptId}
						focusFilePath={focusFilePath}
					/>
					<WorkRoutingHistory key={`routing:${item.id}`} workItemId={item.id} />
				</>
			) : tab === "activity" ? (
				<>
					<PageSection aria-label={OS_COPY.work.activity}>
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>{OS_COPY.work.activity}</SectionTitle>
								<SectionDescription>
									{OS_COPY.work.activityDescription}
								</SectionDescription>
							</SectionHeading>
						</SectionHeader>
						<WorkItemCommentComposer key={item.id} itemId={item.id} />
						{commentPaging.cursor && olderComments.isError ? (
							<DetailUnavailable
								resource="Older comments"
								error={olderComments.error}
							/>
						) : commentPaging.cursor && olderComments.isPending ? (
							<Skeleton className="h-16" />
						) : commentPage?.comments.length ? (
							<Collection
								aria-label={OS_COPY.work.activity}
								className="[&>li]:px-4 [&>li]:py-3"
							>
								{commentPage.comments
									.slice()
									.reverse()
									.map((comment) => (
										<li className="min-w-0" key={comment.id}>
											<WorkActorAvatar
												actor={workActorReference(
													comment.authorType,
													comment.authorId,
													comment.metadata,
												)}
												name={
													principalNames.get(
														`${comment.authorType}:${comment.authorId}`,
													) ?? "Team member"
												}
											/>
											<Text role="label" tone="secondary">
												{principalNames.get(
													`${comment.authorType}:${comment.authorId}`,
												) ?? "Team member"}{" "}
												·{" "}
												<time
													dateTime={comment.createdAt}
													title={absoluteTime(comment.createdAt)}
												>
													{workDate(comment.createdAt, true)}
												</time>
											</Text>
											<WorkItemCommentBody
												itemId={item.id}
												commentId={comment.id}
												body={comment.body}
												editedAt={commentEditedAt(comment.metadata)}
												own={
													commentPage.ownCommentIds?.includes(comment.id) ??
													false
												}
											>
												<WorkItemDescription
													item={item}
													comments={[]}
													content={comment.body}
													interactive={false}
												/>
											</WorkItemCommentBody>
										</li>
									))}
							</Collection>
						) : (
							<Text tone="secondary">{OS_COPY.work.emptyActivity}</Text>
						)}
						<PageControls
							label="comment"
							hasPrevious={commentPaging.hasPrevious}
							hasNext={Boolean(commentPage?.commentsNextCursor)}
							onPrevious={commentPaging.reset}
							onBack={commentPaging.previous}
							onNext={() => {
								if (commentPage?.commentsNextCursor)
									commentPaging.next(commentPage.commentsNextCursor);
							}}
						/>
					</PageSection>
					{events.isError ? (
						<LoadError
							title="History couldn't load"
							error={events.error}
							onRetry={() => events.refetch({ cancelRefetch: false })}
							retrying={events.isFetching}
						/>
					) : events.isPending ? (
						<Skeleton className="h-16" />
					) : (
						<WorkHistory
							events={events.data.events}
							filingUndoItem={canUndoFiling ? { ...item } : undefined}
							principalNames={principalNames}
						/>
					)}
				</>
			) : tab === "evidence" ? (
				<WorkEvidenceLedger
					workItemId={item.id}
					evidence={evidence.data?.data ?? []}
					error={evidence.error}
					onRetry={() => evidence.refetch({ cancelRefetch: false })}
					retrying={evidence.isFetching}
					controls={
						<PageControls
							hasPrevious={evidencePaging.hasPrevious}
							hasNext={Boolean(evidence.data?.nextCursor)}
							onPrevious={evidencePaging.reset}
							onBack={evidencePaging.previous}
							onNext={() => {
								if (evidence.data?.nextCursor)
									evidencePaging.next(evidence.data.nextCursor);
							}}
						/>
					}
				/>
			) : (
				<WorkItemRelations item={item} />
			)}
		</DetailLayout>
	);
}
