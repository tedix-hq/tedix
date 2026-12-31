import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { osApi } from "@/lib/api";
import { useLocalTaskChat } from "@/components/local-task-chat";
import { isLocalSession } from "@/lib/local-inference";
import { osQuery } from "@/lib/os-query-options";
import {
	awaitsHumanTaskOperator,
	humanHandInStep,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-item-detail";
import { WorkHumanHandIn } from "./work-human-hand-in";
import { WorkActorOwnerContext } from "./work-actor-avatar";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { Badge } from "@/components/kumo/badge";
import {
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { DetailLayout } from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { useOsFormattingPreferences, sentenceCase } from "@/lib/format";
import {
	type WorkFactoryCursor,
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
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { usePushConversation } from "@/lib/use-push-conversation";
import { isAttemptInProgress, isLiveAttempt } from "@/lib/work-check-state";
import { plainWorkText, workChecklist } from "@/lib/work-detail";
import { workDoerName } from "@/lib/work-display";
import { WORK_ITEM_TABS, type WorkItemTab } from "@/lib/work-route-search";
import { OS_COPY } from "@/shared/os-copy";
import { DetailUnavailable } from "./detail-unavailable";
import { ResourceNewsDialog } from "./resource-news-dialog";
import { WorkItemActivity } from "./work-item-activity";
import { WorkEvidenceLedger } from "./work-item-evidence-ledger";
import { WorkItemFacts } from "./work-item-facts";
import { WorkItemOverview } from "./work-item-overview";
import { WorkItemBack, WorkItemPending } from "./work-item-pending";
import { WorkItemRelations } from "./work-item-relations";
import { WorkItemRuns } from "./work-item-runs";
import {
	dispositionVariant,
	WorkItemAcceptance,
	WorkItemCompletion,
} from "./work-item-status";
import { useCancelTask } from "./use-cancel-task";
import { StartReopenedTask } from "./work-start-reopened";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import { useWorkItemWebMcpTools } from "./work-item-webmcp-tools";
import {
	PageControls,
	useCursorPaging,
	useWorkPrincipalNames,
} from "./work-operations-shared";

const WORK_ITEM_TAB_LABELS: Record<WorkItemTab, string> = {
	get overview() {
		return germanCopy("Overview", "Übersicht");
	},
	get runs() {
		return germanCopy("Runs", "Ausführungen");
	},
	get activity() {
		return germanCopy("Activity", "Aktivität");
	},
	get evidence() {
		return germanCopy("Evidence", "Nachweise");
	},
	get children() {
		return germanCopy("Related tasks", "Verwandte Aufgaben");
	},
};

/** Copies the Work item's link or ID from its '⋯' menu. */
async function copyWithToast(value: string, done: string) {
	if (await copyText(value)) toast.success(done);
	else
		toast.warning(
			germanCopy(
				"Copy it by hand; the clipboard is blocked",
				"Kopiere den Text von Hand. Die Zwischenablage ist blockiert.",
			),
		);
}

export function WorkItemPage({
	itemId,
	focusAttemptId,
	focusFilePath,
	focusCommentId,
	focusNewsId,
	onClearCommentFocus,
	tab: requestedTab,
	onTabChange,
}: {
	itemId: string;
	focusAttemptId?: string;
	focusFilePath?: string;
	focusCommentId?: string;
	focusNewsId?: string;
	onClearCommentFocus?: () => void;
	tab?: WorkItemTab;
	onTabChange?: (tab: WorkItemTab) => void;
}) {
	useOsFormattingPreferences();
	const visibilityRef = usePushConversation<HTMLElement>(`work-item:${itemId}`);
	const attemptPaging = useCursorPaging<WorkFactoryCursor>();
	const evidencePaging = useCursorPaging<WorkFactoryCursor>();
	const commentPaging = useCursorPaging<WorkFactoryCursor>();
	const eventPaging = useCursorPaging<number>();
	const detail = useQuery(workItemDetailQueryOptions(itemId));
	const olderComments = useQuery(
		workItemCommentsQueryOptions(
			itemId,
			commentPaging.cursor,
			commentPaging.cursor ? undefined : focusCommentId,
		),
	);
	const readiness = useQuery(workItemReadinessQueryOptions(itemId));
	const attempts = useQuery(
		workItemAttemptsQueryOptions(itemId, attemptPaging.cursor),
	);
	const evidence = useQuery(
		workItemEvidenceQueryOptions(itemId, evidencePaging.cursor),
	);
	const events = useQuery(
		workItemEventsQueryOptions(itemId, eventPaging.cursor),
	);
	const children = useQuery(workItemChildrenQueryOptions(itemId));
	const proposalVerdict = useQuery(workProposalVerdictQueryOptions(itemId));
	const workDetail = detail.data;
	const item = workDetail?.workItem;
	const principalNames = useWorkPrincipalNames(item?.orgId);
	const viewerId = useContext(WorkActorOwnerContext);
	const latestAttempts = useQuery({
		...workItemAttemptsQueryOptions(itemId),
		// Asking this computer is quick, so its tasks show progress at once.
		...(isLocalSession() ? { refetchInterval: 3_000 } : {}),
	});
	const latestAttempt = latestAttempts.data?.data[0];
	const localChat = useLocalTaskChat(latestAttempt);
	// The completed task can arrive before the newest run's recorded result.
	const resultPending =
		item?.disposition === "completed" &&
		latestAttempt?.outcome === null &&
		isAttemptInProgress(latestAttempt.runtimeState);
	const { refetch: refetchAttempts } = latestAttempts;
	useEffect(() => {
		if (resultPending) void refetchAttempts({ cancelRefetch: false });
	}, [resultPending, refetchAttempts]);
	const operatorRole = useOsOperationalContext().data?.authority?.role;
	useDocumentTitle(
		item ? `${item.title} · Work` : germanCopy("Task", "Aufgabe"),
	);
	useWorkItemWebMcpTools(itemId);
	const cancelTask = useCancelTask();
	const client = useQueryClient();
	const [newsOpen, setNewsOpen] = useState(false);
	const { mutate: markNewsRead } = useMutation({
		...osQuery.workspaceUnread.markTaskNewsRead.mutationOptions(),
		onSuccess: () =>
			client.invalidateQueries({ queryKey: osQuery.workspaceUnread.key() }),
	});
	const visibleItemId = item?.id;
	useEffect(() => {
		if (visibleItemId && focusNewsId)
			markNewsRead({ workItemId: visibleItemId, eventId: focusNewsId });
	}, [visibleItemId, focusNewsId, markNewsRead]);
	const [reopenVersion, setReopenVersion] = useState<{
		id: string;
		version: number;
	} | null>(null);
	const reopen = useMutation({
		mutationFn: (task: { id: string; version: number }) =>
			osApi.workItems.reopenTask({
				id: task.id,
				expectedWorkItemVersion: task.version,
			}),
		onSuccess: () => {
			setReopenVersion(null);
			toast.success(germanCopy("Task reopened", "Aufgabe wieder geöffnet"));
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});

	// Ledger failures must not prevent the task itself from appearing.
	if (detail.isPending) return <WorkItemPending />;
	if (detail.isError || !workDetail || !item)
		return (
			<DetailLayout
				back={<WorkItemBack />}
				error={
					<DetailUnavailable
						resource={germanCopy("Task", "Aufgabe")}
						error={detail.error}
					/>
				}
			/>
		);

	const canComplete =
		item.disposition === "accepted" && workDetail.canComplete === true;
	const hasActiveAttempt = isLiveAttempt(latestAttempt);
	const earlierAnswer =
		item.disposition === "accepted" &&
		!item.handedInAt &&
		latestAttempt?.executorType === "tedi" &&
		(latestAttempt.metadata?.answerForEarlierTaskText === true ||
			workDetail.comments.some(
				(comment) =>
					comment.authorType === "tedi" &&
					comment.authorId === latestAttempt.executorId &&
					comment.metadata?.childRunId === latestAttempt.runId &&
					comment.metadata?.answerForEarlierTaskText === true,
			));
	const mayDecide = operatorRole === "owner" || operatorRole === "admin";
	const canCancel =
		mayDecide &&
		item.disposition === "accepted" &&
		latestAttempts.isSuccess &&
		!hasActiveAttempt;
	const canUndoFiling =
		mayDecide &&
		item.disposition !== "completed" &&
		item.disposition !== "cancelled" &&
		!hasActiveAttempt &&
		!(attempts.data?.data ?? []).some((attempt) => isLiveAttempt(attempt));
	const isCheckItem = item.metadata?.reviewStep === "check";
	const awaitsApproval =
		(Boolean(item.handedInAt) && item.reviewPolicy === "approval") ||
		awaitsHumanTaskOperator(item);
	// Agents complete landed Work through its Check; a person completes a Check
	// only when no run is live. Work handed in for a person's approval always
	// offers that person the approval.
	const agentsComplete =
		!isCheckItem &&
		!awaitsApproval &&
		(latestAttempt?.outcome === "landed_unverified" ||
			workCompletionNeedsCheckNote(item));
	// A link to one run opens Runs; otherwise the page opens on Overview.
	const tab: WorkItemTab =
		requestedTab ??
		(focusCommentId ? "activity" : focusAttemptId ? "runs" : "overview");
	// With the checklist done, the next step is whatever the run panel says.
	const runNextStep = hasActiveAttempt
		? localChat.needsApproval
			? germanCopy(
					"Approve or deny what Tedi asks in its chat",
					"Genehmige oder lehne die Anfrage des Tedis im Chat ab",
				)
			: germanCopy(
					"Wait for the run in progress to finish",
					"Warte, bis die laufende Ausführung abgeschlossen ist",
				)
		: latestAttempt?.outcome === "landed_unverified"
			? germanCopy(
					"Check that the change works in the live app",
					"Prüfe die Änderung in der produktiven App",
				)
			: undefined;
	const checklistUpdates =
		workDetail.checklistStates?.map((workChecklist) => ({
			metadata: { workChecklist },
		})) ?? workDetail.comments;
	const humanStep = humanHandInStep(item);
	const handedInBy = item.metadata?.humanHandInBy;
	const handInNote = item.metadata?.humanHandInNote;
	const handIn =
		item.handedInAt && typeof handedInBy === "string"
			? {
					by:
						(workDetail.handedInByMe ?? viewerId === handedInBy)
							? "you"
							: (principalNames.get(`user:${handedInBy}`) ??
								"the assigned person"),
					note:
						typeof handInNote === "string" && handInNote.trim()
							? handInNote
							: undefined,
				}
			: undefined;
	const feedback = item.metadata?.handInFeedback;
	const changes =
		!item.handedInAt &&
		item.disposition === "accepted" &&
		isRecord(feedback) &&
		typeof feedback.reason === "string"
			? feedback.reason
			: undefined;
	const nextStep = humanStep
		? humanStep.reviewers
			? workDetail.handedInByMe
				? `${humanStep.reviewers.charAt(0).toUpperCase()}${humanStep.reviewers.slice(1)} reviews your result`
				: germanCopy(
						"Review the handed-in result",
						"Prüfe das eingereichte Ergebnis",
					)
			: germanCopy(
					"Make the requested changes and hand in the task again",
					"Nimm die gewünschten Änderungen vor und reiche die Aufgabe erneut ein",
				)
		: (workChecklist(item.description ?? "", checklistUpdates).find(
				(task) => !task.checked,
			)?.text ??
			runNextStep ??
			(item.disposition === "proposed"
				? isLocalSession() || mayDecide
					? germanCopy("Accept or decline it", "Annehmen oder ablehnen")
					: germanCopy(
							"An organization owner or admin accepts or declines it",
							"Ein Inhaber oder Administrator der Organisation nimmt sie an oder lehnt sie ab",
						)
				: item.disposition !== "accepted" || item.executorType !== "human"
					? undefined
					: workDetail.canHandIn
						? germanCopy(
								"Do the task, then choose Hand in",
								"Erledige die Aufgabe und wähle dann „Einreichen“",
							)
						: `${workDoerName(item, principalNames) ?? "A person"} does it and hands in the result`));
	const verdict =
		proposalVerdict.data?.status === "current"
			? proposalVerdict.data.verdict
			: undefined;
	// Older holds required a project for automatic triage. A person can accept
	// without one, so that stored instruction does not apply to this decision.
	const recommendation =
		verdict?.decision === "hold" &&
		verdict.reason !== "There is no active project."
			? verdict.recommendation
			: undefined;
	const primaryAction =
		mayDecide && item.disposition === "accepted" && isReopenedHold(item) ? (
			<StartReopenedTask key={`${item.id}:${item.version}`} item={item} />
		) : workDetail.canHandIn &&
		  latestAttempts.isSuccess &&
		  !hasActiveAttempt ? (
			<WorkHumanHandIn
				key={`${item.id}:${item.version}`}
				id={item.id}
				version={item.version}
			/>
		) : canComplete &&
		  !hasActiveAttempt &&
		  (!agentsComplete || earlierAnswer) ? (
			<WorkItemCompletion
				key={awaitsApproval ? `${item.id}:${item.version}` : item.id}
				itemId={item.id}
				requiresNote={workCompletionNeedsCheckNote(item)}
				handInVersion={awaitsApproval ? item.version : undefined}
				earlierAnswer={earlierAnswer}
			/>
		) : null;
	const updated = item.updatedAt ?? item.createdAt;
	const counts: Partial<Record<WorkItemTab, number>> = {
		runs: attempts.data?.data.length,
		evidence: evidence.data?.data.length,
		activity: workDetail.commentCount ?? workDetail.comments.length,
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
			className={
				// Below the wide layout a chosen tab shows its own content first.
				item.disposition === "completed" || tab !== "overview"
					? "max-lg:[&_[data-slot=detail-summary]]:order-last!"
					: undefined
			}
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
					{handIn && (
						<li>
							{germanCopy(
								`Handed in by ${handIn.by}`,
								`Eingereicht von ${handIn.by}`,
							)}
							{humanStep?.reviewers &&
								` · ${humanStep.label}: ${humanStep.reviewers}`}
						</li>
					)}
					{changes && (
						<li>
							{germanCopy(
								"Sent back for changes",
								"Zur Überarbeitung zurückgegeben",
							)}
						</li>
					)}
					<li>
						{germanCopy("Updated", "Aktualisiert")}{" "}
						<time dateTime={updated} title={absoluteTime(updated)}>
							{relativeTime(updated)}
						</time>
					</li>
				</>
			}
			actions={primaryAction}
			menuLabel={germanCopy("More task actions", "Weitere Aufgabenaktionen")}
			menu={
				<>
					<DropdownMenuItem
						onClick={() =>
							void copyWithToast(
								`${window.location.origin}/work/items/${item.id}`,
								germanCopy("Link copied", "Link kopiert"),
							)
						}
					>
						{OS_COPY.work.copyLink}
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() =>
							void copyWithToast(
								item.id,
								germanCopy("Task ID copied", "Aufgaben-ID kopiert"),
							)
						}
					>
						{germanCopy("Copy task ID", "Aufgaben-ID kopieren")}
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setNewsOpen(true)}>
						{germanCopy("Task updates…", "Aufgabenmeldungen …")}
					</DropdownMenuItem>
					{mayDecide &&
						item.disposition === "cancelled" &&
						item.acceptedAt &&
						item.executorType && (
							<DropdownMenuItem
								onClick={() => {
									reopen.reset();
									setReopenVersion({ id: item.id, version: item.version });
								}}
							>
								{germanCopy("Reopen task…", "Aufgabe erneut öffnen …")}
							</DropdownMenuItem>
						)}
					{canCancel || workDetail.canWithdraw ? (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								variant="danger"
								onClick={() => cancelTask.ask(item, !canCancel)}
							>
								{canCancel
									? germanCopy("Cancel task…", "Aufgabe abbrechen …")
									: germanCopy(
											"Withdraw proposal…",
											"Vorschlag zurückziehen …",
										)}
							</DropdownMenuItem>
						</>
					) : null}
				</>
			}
			tabs={
				<KumoTabs
					aria-label={germanCopy("Task sections", "Aufgabenbereiche")}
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
				<WorkItemFacts
					item={item}
					detail={workDetail}
					principalNames={principalNames}
					nextStep={nextStep}
					latestAttempt={latestAttempt}
				/>
			}
			summaryLabel={germanCopy("Task summary", "Aufgabenübersicht")}
		>
			{item.disposition === "proposed" && (
				<WorkItemAcceptance
					item={item}
					recommendation={recommendation}
					isProposer={workDetail.canWithdraw === true}
					onWithdraw={
						workDetail.canWithdraw
							? () => cancelTask.ask(item, true)
							: undefined
					}
				/>
			)}
			{tab === "overview" ? (
				<WorkItemOverview
					humanStepShown={!!humanStep}
					changes={changes}
					handIn={handIn}
					detail={workDetail}
					principalNames={principalNames}
					readiness={readiness.data}
					proposalVerdict={proposalVerdict.data}
					latestAttempts={latestAttempts}
					earlierAnswer={earlierAnswer}
					checklistUpdates={checklistUpdates}
				/>
			) : tab === "runs" ? (
				<WorkItemRuns
					item={item}
					principalNames={principalNames}
					attempts={attempts}
					attemptPaging={attemptPaging}
					focusAttemptId={focusAttemptId}
					focusFilePath={focusFilePath}
				/>
			) : tab === "activity" ? (
				<WorkItemActivity
					item={item}
					principalNames={principalNames}
					firstCommentPage={workDetail}
					olderComments={olderComments}
					commentPaging={commentPaging}
					focusCommentId={focusCommentId}
					onClearCommentFocus={onClearCommentFocus}
					events={events}
					eventPaging={eventPaging}
					canUndoFiling={canUndoFiling}
				/>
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
			{cancelTask.dialog}
			<ResourceNewsDialog
				target={{ type: "task", id: item.id }}
				open={newsOpen}
				onOpenChange={setNewsOpen}
			/>
			<ConfirmDialog
				open={reopenVersion?.id === item.id}
				onOpenChange={(open) => {
					if (!open) setReopenVersion(null);
				}}
				title={germanCopy("Reopen this task?", "Diese Aufgabe erneut öffnen?")}
				description={germanCopy(
					`“${plainWorkText(item.title)}” will return to Accepted with the same assignment and approval requirements. Its cancellation stays in the history. ${item.executorType === "human" ? "No run will start." : "No run will start until someone chooses Start task."}`,
					`„${plainWorkText(item.title)}“ wechselt zurück zu „Angenommen“. Die Zuweisung und erforderlichen Freigaben bleiben gleich. Der Abbruch bleibt im Verlauf. ${item.executorType === "human" ? "Es startet kein Lauf." : "Ein Lauf startet erst, wenn jemand „Aufgabe starten“ wählt."}`,
				)}
				confirmLabel={germanCopy("Reopen task", "Aufgabe erneut öffnen")}
				cancelLabel={germanCopy("Keep cancelled", "Abgebrochen lassen")}
				pendingLabel={germanCopy("Reopening…", "Wird erneut geöffnet …")}
				isPending={reopen.isPending}
				error={reopen.error}
				onConfirm={() => reopenVersion && reopen.mutate(reopenVersion)}
			/>
		</DetailLayout>
	);
}
