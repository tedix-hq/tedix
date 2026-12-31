import { useQuery } from "@tanstack/react-query";
import { workItemsAwaitingMyApprovalQueryOptions } from "@/lib/query-options/work-detail";
import { CaretRight, CheckCircle } from "@phosphor-icons/react";
import { errorMessage } from "@/lib/orpc-error";
import { type ReactNode, useState } from "react";
import { ActivityAutoApproval } from "@/components/activity-auto-approval";
import { ActivityHistory } from "@/components/activity-history";
import { WorkspaceActivity } from "@/components/workspace-activity";
import { UnreadBadge } from "@/components/unread-badge";
import { UnreadList } from "@/components/unread-list";
import { useUnreadNoticeCount } from "@/lib/workspace-unread";
import { needsYouLabel, needsYouText, useNeedsYou } from "@/lib/use-needs-you";
import { useApprovalInbox } from "@/components/approval-inbox";
import {
	groupApprovalItems,
	partitionApprovalDigest,
} from "@/components/approval-inbox-filters";
import { ApprovalRow } from "@/components/approval-notifications-row";
import {
	activityScopes,
	type ActivityScope,
	type ActivityTab,
} from "@/components/approval-notifications-scope";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Empty } from "@/components/kumo/empty";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { useNow } from "@/lib/use-now";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";

const approvalGroupHeadingClassName =
	"m-0 flex min-w-0 items-center gap-2 wrap-anywhere px-4 pb-1 pt-3 text-kumo-subtle type-tedix-caption font-semibold";

/**
 * The panel's tabs and lists. Opened inside a workspace, Needs you and
 * History start on that workspace and can be switched to everywhere.
 */
export function ActivityPanel({
	conversationId = null,
	workspaceId = null,
	tab,
	onTabChange,
	onClose,
	heading,
}: {
	conversationId?: string | null;
	workspaceId?: string | null;
	tab: ActivityTab;
	onTabChange: (tab: ActivityTab) => void;
	/** Close the panel after following a link out of it. */
	onClose: () => void;
	/** The title and the one-line summary, drawn by the surface that hosts the panel. */
	heading: (summary: string) => ReactNode;
}) {
	useOsLocale();
	const [scope, setScope] = useState<ActivityScope>("workspace");
	const here = workspaceId !== null && scope === "workspace";
	const inbox = useApprovalInbox({
		conversationId,
		workspaceId: here ? workspaceId : null,
	});
	const { count } = inbox;
	const { count: waiting, more } = useNeedsYou();
	const handIns = useQuery(workItemsAwaitingMyApprovalQueryOptions());
	const unread = useUnreadNoticeCount();
	const shown = inbox.workspace ?? {
		items: inbox.items,
		count,
		loading: inbox.loading,
	};
	const waitingHere = here ? shown.count : waiting;
	const empty = shown.count === 0 && waitingHere === 0;
	const loading = empty && (shown.loading || (!here && handIns.isLoading));
	const readError = inbox.readError ?? (here ? null : handIns.error);
	const retryReads = () => {
		if (inbox.readError) void inbox.retryReads();
		if (!here && handIns.isError) void handIns.refetch();
	};
	const elsewhere = Math.max(0, waiting - shown.count);
	const now = useNow(tab === "review" && shown.items.length > 0, 5_000);
	const { urgent, routine } = partitionApprovalDigest(shown.items, now);
	const renderRow = (row: typeof shown.items) => (
		<ApprovalRow
			busy={row.some((entry) => inbox.isPending(entry.key))}
			items={row}
			key={row[0]?.key}
			onDecide={(choice) => void inbox.decide(row, choice)}
			onNavigate={onClose}
			onRefresh={() => void inbox.refresh()}
		/>
	);
	return (
		<>
			<Tabs
				className="flex min-h-0 flex-1 flex-col gap-0"
				onValueChange={(value) => onTabChange(value as ActivityTab)}
				value={tab}
			>
				<header className="z-10 grid min-w-0 grid-cols-[minmax(0,1fr)] shrink-0 gap-2 border-b border-kumo-hairline bg-kumo-base px-4 pt-3">
					<div className="grid min-w-0 gap-0.5">
						{heading(
							tab === "history"
								? germanCopy(
										"Review recent approvals and app actions.",
										"Letzte Genehmigungen und App-Aktionen ansehen.",
									)
								: tab === "unread"
									? germanCopy(
											"Updates you haven’t read.",
											"Deine ungelesenen Mitteilungen.",
										)
									: tab === "auto"
										? germanCopy(
												"Manage rules for automatic approval.",
												"Regeln für automatische Genehmigungen verwalten.",
											)
										: tab === "workspace"
											? germanCopy(
													"Activity in this workspace.",
													"Aktivität in diesem Arbeitsbereich.",
												)
											: loading
												? germanCopy(
														"Checking for approval requests…",
														"Anfragen werden geprüft …",
													)
												: waitingHere > 0 && !here
													? needsYouText(waitingHere, more)
													: readError
														? germanCopy(
																"Approvals could not be loaded.",
																"Genehmigungen konnten nicht geladen werden.",
															)
														: shown.count === 0
															? here
																? germanCopy(
																		"No requests awaiting approval in this workspace.",
																		"In diesem Arbeitsbereich wartet keine Anfrage auf Genehmigung.",
																	)
																: germanCopy(
																		"No requests awaiting approval.",
																		"Keine offenen Genehmigungen.",
																	)
															: germanCopy(
																	`${shown.count} waiting for your decision${here ? " in this workspace" : ""}`,
																	`${shown.count} ${shown.count === 1 ? "Anfrage wartet" : "Anfragen warten"} ${here ? "hier " : ""}auf deine Entscheidung.`,
																),
						)}
					</div>
					<TabsList
						aria-label={germanCopy(
							"Activity and approvals sections",
							"Bereiche für Aktivität und Genehmigungen",
						)}
						variant="line"
					>
						<TabsTrigger className="px-2!" value="review">
							{germanCopy("Needs you", "Für dich")}
							{waitingHere > 0 ? (
								<Badge className="ml-1.5 tabular-nums" variant="secondary">
									{needsYouLabel(waitingHere, !here && more)}
								</Badge>
							) : null}
						</TabsTrigger>
						<TabsTrigger className="px-2!" value="unread">
							{germanCopy("Unread", "Ungelesen")}
							<UnreadBadge
								className="ml-1.5"
								{...unread}
								label={germanCopy("unread", "ungelesen")}
							/>
						</TabsTrigger>
						<TabsTrigger className="px-2!" value="auto">
							{germanCopy("Automatic rules", "Regeln")}
						</TabsTrigger>
						<TabsTrigger className="px-2!" value="history">
							{germanCopy("History", "Verlauf")}
						</TabsTrigger>
						{workspaceId ? (
							<TabsTrigger className="px-2!" value="workspace">
								{germanCopy("Workspace", "Bereich")}
							</TabsTrigger>
						) : null}
					</TabsList>
				</header>

				<TabsContent
					className="min-h-0 flex-1 overflow-y-auto overflow-x-clip overscroll-contain pb-2"
					value={tab}
				>
					{workspaceId && (tab === "review" || tab === "history") ? (
						<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pt-3">
							<SegmentedControl
								ariaLabel={germanCopy(
									"Show activity from",
									"Aktivität anzeigen aus",
								)}
								className="sm:w-fit"
								compact
								onValueChange={setScope}
								options={activityScopes()}
								value={scope}
							/>
							{here && tab === "review" && elsewhere > 0 ? (
								<Text as="span" role="label" tone="secondary">
									{germanCopy(
										`${elsewhere} more waiting elsewhere`,
										`${elsewhere} weitere ${elsewhere === 1 ? "Anfrage" : "Anfragen"} außerhalb dieses Bereichs`,
									)}
								</Text>
							) : null}
						</div>
					) : null}
					{tab === "workspace" && workspaceId ? (
						<>
							<section
								aria-labelledby="workspace-applies-without-asking-title"
								className="grid min-w-0 gap-2 border-b border-kumo-hairline px-4 py-3"
								data-testid="workspace-applies-without-asking"
							>
								<Text
									as="h3"
									id="workspace-applies-without-asking-title"
									role="label"
								>
									{germanCopy(
										"What applies without asking",
										"Was ohne Nachfrage angewendet wird",
									)}
								</Text>
								<Text as="p" className="m-0" role="caption" tone="secondary">
									{germanCopy(
										"In Auto, new files and edits the agent makes to docs, sheets and slides here apply at once; undo them from the reply or from the file's version history. In the asking modes they are staged for your review on one card in the chat, and nothing changes until you accept. Removing content, deleting, sharing and anything outside this workspace always wait for you.",
										"Im Automatikmodus werden neue Dateien und Änderungen an Dokumenten, Tabellen und Folien sofort übernommen. Du kannst sie über die Antwort oder den Versionsverlauf rückgängig machen. In Modi mit Rückfrage siehst du die Vorschläge auf einer Karte im Chat. Erst nach deiner Zustimmung ändert sich etwas. Inhalte entfernen, Dateien löschen oder freigeben und Aktionen außerhalb dieses Arbeitsbereichs erfordern immer deine Zustimmung.",
									)}
								</Text>
							</section>
							<WorkspaceActivity workspaceId={workspaceId} />
						</>
					) : tab === "unread" ? (
						<UnreadList onNavigate={onClose} />
					) : tab === "auto" ? (
						<ActivityAutoApproval canChange={inbox.canDecide} />
					) : tab === "history" ? (
						<ActivityHistory
							tediNames={inbox.tediNames}
							workspaceId={here ? workspaceId : null}
						/>
					) : loading ? (
						<div aria-busy className="px-4 py-3">
							<ListSkeleton rows={3} rowClassName="h-16" />
						</div>
					) : readError && empty ? (
						<LoadError
							className="mx-4 my-3 w-auto"
							error={readError}
							onRetry={retryReads}
							retrying={inbox.readRetrying || (!here && handIns.isRefetching)}
							title={germanCopy(
								"Approvals could not be loaded",
								"Genehmigungen konnten nicht geladen werden",
							)}
						/>
					) : empty ? (
						<Empty
							appearance="inline"
							className="px-4! py-6!"
							icon={
								<CheckCircle
									aria-hidden
									className="text-kumo-subtle"
									size={24}
								/>
							}
							title={
								here
									? germanCopy(
											"No approvals waiting in this workspace",
											"Keine offenen Genehmigungen in diesem Arbeitsbereich",
										)
									: germanCopy(
											"No approvals waiting",
											"Keine offenen Genehmigungen",
										)
							}
							description={
								here
									? germanCopy(
											"When an agent needs your OK for something in this workspace, it waits here.",
											"Hier erscheinen Anfragen von Agenten für diesen Arbeitsbereich.",
										)
									: germanCopy(
											"When an agent needs your OK to change, send or pay for something, it waits here.",
											"Hier erscheinen Anfragen, wenn ein Agent etwas ändern, senden oder bezahlen möchte.",
										)
							}
						/>
					) : (
						<div className="grid grid-cols-[minmax(0,1fr)]">
							{readError ? (
								<LoadError
									className="mx-4 my-3 w-auto"
									error={readError}
									onRetry={retryReads}
									retrying={
										inbox.readRetrying || (!here && handIns.isRefetching)
									}
									title={germanCopy(
										"Some approvals could not be loaded",
										"Einige Genehmigungen konnten nicht geladen werden",
									)}
								/>
							) : null}
							{!here && waiting > 0 && (
								<Link
									href="/work?tab=needs-you"
									className="px-4 py-3"
									onClick={onClose}
								>
									{germanCopy(
										`Open Needs you (${needsYouLabel(waiting, more)} waiting)`,
										`„Für dich“ öffnen (${needsYouLabel(waiting, more)} offen)`,
									)}
								</Link>
							)}
							{!here && handIns.data?.data.length ? (
								<section aria-labelledby="activity-hand-ins">
									<h3
										className={approvalGroupHeadingClassName}
										id="activity-hand-ins"
									>
										{germanCopy(
											"Results awaiting your approval",
											"Ergebnisse, die auf deine Genehmigung warten",
										)}
									</h3>
									<ul className="m-0 list-none p-0">
										{handIns.data.data.map((item) => (
											<li key={item.id}>
												<Link
													className="flex px-4 py-2.5 wrap-anywhere"
													href={`/work/items/${item.id}`}
													onClick={onClose}
													variant="collection"
												>
													{sanitizeUntrustedText(item.title)}
												</Link>
											</li>
										))}
									</ul>
								</section>
							) : null}
							{!here && inbox.workStartPending.length > 0 && (
								<Link
									href="/work?tab=needs-you&type=approvals"
									className="px-4 py-3"
									onClick={onClose}
								>
									{germanCopy(
										`Review requests to start Work (${inbox.workStartPending.length})`,
										`Anfragen zum Aufgabenstart prüfen (${inbox.workStartPending.length})`,
									)}
								</Link>
							)}
							{urgent.length > 0 ? (
								<ul
									aria-label={germanCopy(
										"Immediate approvals",
										"Dringende Genehmigungen",
									)}
									className="m-0 list-none p-0"
								>
									{urgent.map((item) => renderRow([item]))}
								</ul>
							) : null}
							{routine.length > 0 ? (
								<Collapsible className="px-4">
									<CollapsibleDefaultTrigger>
										{germanCopy(
											`Waiting requests (${routine.length})`,
											`Offene Anfragen (${routine.length})`,
										)}
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent>
										{groupApprovalItems(routine).map((group) => (
											<section
												aria-label={germanCopy(
													`${group.label}: ${group.items.length} waiting`,
													`${group.label}: ${group.items.length} offen`,
												)}
												className="border-b border-kumo-hairline last:border-b-0"
												key={group.key}
											>
												<h3 className={approvalGroupHeadingClassName}>
													{sanitizeUntrustedText(group.label)}
													<span className="shrink-0 tabular-nums font-normal">
														{group.items.length}
													</span>
												</h3>
												<ul className="m-0 grid grid-cols-[minmax(0,1fr)] list-none p-0 pb-1">
													{group.items.map((item) => renderRow([item]))}
												</ul>
											</section>
										))}
									</CollapsibleDefaultContent>
								</Collapsible>
							) : null}
						</div>
					)}
				</TabsContent>
			</Tabs>

			{tab === "review" && inbox.outcome ? (
				<div className="px-4 py-2" role="status">
					<Text as="p" className="m-0" role="label">
						{sanitizeUntrustedText(inbox.outcome.message)}
					</Text>
				</div>
			) : null}
			{tab === "review" && inbox.error ? (
				<Text className="m-0 px-4 py-2" role="label" tone="error">
					{germanCopy(
						"The decision could not be recorded:",
						"Die Entscheidung konnte nicht gespeichert werden:",
					)}{" "}
					{errorMessage(
						inbox.error,
						germanCopy("Please try again", "Bitte erneut versuchen"),
					)}
				</Text>
			) : null}
			<footer className="shrink-0 border-t border-kumo-hairline bg-kumo-base px-2 py-1.5">
				<Link
					className="flex min-h-9 w-full min-w-0 items-center justify-between rounded-md px-2 text-kumo-default type-tedix-control max-sm:min-h-11"
					href="/work?tab=needs-you&type=approvals"
					onClick={onClose}
					variant="collection"
				>
					{germanCopy("Open the approvals page", "Genehmigungen öffnen")}
					<CaretRight aria-hidden size={14} />
				</Link>
			</footer>
		</>
	);
}
