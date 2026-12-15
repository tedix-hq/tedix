import { decisionOutcome } from "@/lib/decision-outcome";
import {
	WorkListSkeleton,
	WorkReadFailure,
	WorkEmpty,
} from "@/components/work-surface-primitives";
import { markdownLineToPlainText } from "@tedix/api-contract/utils/markdown-plain-text";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interactions";
import { latestDraftOf } from "@/components/work-interaction-draft";
import {
	interactionContextLabel,
	interactionSubject,
	isCaptureHealthRequest,
} from "@/lib/work-interaction-display";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { useEffect, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { WorkInteractionDecisionCard } from "@/components/work-interaction-decision-card";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Link } from "@/components/kumo/link";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
	ListLayout,
} from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { isNotFoundError } from "@/lib/orpc-error";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	PageBack,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { SelectItem } from "@/components/kumo/select";
import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { sentenceCase } from "@/lib/format";
import {
	workInteractionDetailQueryOptions,
	workInteractionsQueryOptions,
	workSchedulerQueryOptions,
	workUrgentInteractionsQueryOptions,
} from "@/lib/query-options/work-operations";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { osQueryKeys } from "@/lib/os-query-options";
import { workHref } from "@/lib/work-home-search";
import { useDocumentTitle } from "@/lib/use-document-title";
import { usePushConversation } from "@/lib/use-push-conversation";
import {
	FormPicker,
	useEpicOptions,
	usePrincipalOptions,
	useProjectOptions,
	useWorkItemOptions,
} from "@/components/work-form-pickers";
import { workPrincipalTooltip } from "@/lib/work-display";
import {
	namedWorkPrincipal,
	useWorkPrincipalNames,
	OperationActor,
	MutationError,
	useCursorPaging,
	PageControls,
	answerDeliveryLine,
	urgentInteractionSummary,
	groupSessionQuestions,
} from "./work-operations-shared";

const interactionRequestSchema = z.object({
	contextType: z.enum(["work_item", "case", "project"]),
	contextId: z.string().trim().min(1, "Choose what this request is about."),
	kind: z.enum(["question", "input", "handoff", "coordination"]),
	subject: z.string().trim().min(1, "Enter a subject."),
	reason: z.string().trim().max(300, "Keep the reason to one line."),
	prompt: z.string().trim().min(1, "Enter the requested input."),
	targetType: z.enum(["user", "tedi", "external_agent"]),
	targetId: z.string().trim().min(1, "Choose who should answer."),
});

/** The quiet toggle under a session's newest question. */
function EarlierTurnsToggle({
	count,
	expanded,
	onToggle,
}: {
	count: number;
	expanded: boolean;
	onToggle: () => void;
}) {
	if (count === 0) return null;
	const label = `${count} earlier ${count === 1 ? "turn" : "turns"}`;
	return (
		<Button
			variant="ghost"
			size="xs"
			className="w-fit"
			aria-expanded={expanded}
			onClick={onToggle}
		>
			{expanded ? `Hide ${label}` : label}
		</Button>
	);
}

/** Which sessions' earlier turns are expanded, by request id of the newest. */
function useExpandedGroups() {
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	return {
		isExpanded: (id: string) => expanded.has(id),
		toggle: (id: string) =>
			setExpanded((current) => {
				const next = new Set(current);
				if (!next.delete(id)) next.add(id);
				return next;
			}),
	};
}

type InteractionRow = z.infer<typeof WorkInteractionInboxRowSchema>;

function requestSender(
	{ request, askedBy }: InteractionRow,
	names: ReadonlyMap<string, string>,
) {
	return (
		laneRunnerAsker(request.metadata) ??
		(request.creatorType === "system"
			? "System"
			: (names.get(`${request.creatorType}:${request.creatorId}`) ??
				askedBy ??
				namedWorkPrincipal(request.creatorType, request.creatorId, names)))
	);
}

function requestHref(id: string) {
	return `/work/interactions/${id}`;
}

function CopyRequestLink({ id }: { id: string }) {
	return (
		<DropdownMenuItem
			onClick={async () => {
				if (
					await copyText(new URL(requestHref(id), window.location.origin).href)
				)
					toast.success("Link copied");
				else toast.warning("Copy it by hand; the clipboard is blocked");
			}}
		>
			Copy link
		</DropdownMenuItem>
	);
}

function requestRowActions({ request }: InteractionRow) {
	return (
		<>
			<DropdownMenuLinkItem render={<Link href={requestHref(request.id)} />}>
				Open request
			</DropdownMenuLinkItem>
			<CopyRequestLink id={request.id} />
		</>
	);
}

function requestRowActionsLabel({ request }: InteractionRow) {
	return `Actions for ${interactionSubject(request)}`;
}

function RequestRowMenu({ row }: { row: InteractionRow }) {
	return (
		<RowActionsMenu label={requestRowActionsLabel(row)}>
			{requestRowActions(row)}
		</RowActionsMenu>
	);
}

function requestRows(
	rows: InteractionRow[],
	groups: ReturnType<typeof useExpandedGroups>,
	grouped = true,
) {
	const sessionRows = grouped
		? groupSessionQuestions(rows)
		: rows.map((row) => ({ row, earlier: [] }));
	return sessionRows.flatMap(({ row, earlier }) => [
		{ row, earlierCount: earlier.length },
		...(groups.isExpanded(row.request.id)
			? earlier.map((older) => ({ row: older, earlierCount: 0 }))
			: []),
	]);
}

function requestStatus(
	request: InteractionRow["request"],
	state: InteractionRow["effectiveState"],
) {
	return (
		<Badge variant={state === "open" ? "warning" : "outline"}>
			{decisionOutcome(request, state)?.label ?? sentenceCase(state)}
		</Badge>
	);
}

function NeedsYouNowSection({
	rows,
	names,
}: {
	rows: InteractionRow[];
	names: ReadonlyMap<string, string>;
}) {
	const groups = useExpandedGroups();
	if (rows.length === 0) return null;
	const data = requestRows(rows, groups).map(({ row, earlierCount }) => {
		const { request, workItem } = row;
		const summary = urgentInteractionSummary(request.metadata);
		const subject = interactionSubject(request);
		const reason = isCaptureHealthRequest(request.metadata)
			? ""
			: markdownLineToPlainText(
					request.prompt.split("\n").find((line) => line.trim()) ?? "",
				).slice(0, 240);
		const title = (
			<>
				<Link
					variant="record"
					className="inline-flex min-h-11 items-center py-2"
					href={`/work/interactions/${request.id}`}
				>
					{subject}
				</Link>
				{workItem && workItem.title.trim() !== subject.trim() && (
					<Text as="p" role="label" tone="secondary">
						{workItem.title}
					</Text>
				)}
				<EarlierTurnsToggle
					count={earlierCount}
					expanded={groups.isExpanded(request.id)}
					onToggle={() => groups.toggle(request.id)}
				/>
			</>
		);
		const reasons = (
			<div className="grid gap-2">
				<span className="flex flex-wrap gap-1">
					{summary.reasons.length ? (
						summary.reasons.map((reason) => (
							<Badge key={reason} variant="error">
								{reason}
							</Badge>
						))
					) : (
						<Badge variant="warning">Needs you</Badge>
					)}
				</span>
				{reason && reason !== subject.trim() && (
					<Text as="p" role="label" tone="secondary" className="line-clamp-3">
						{reason}
					</Text>
				)}
			</div>
		);
		const origin = (
			<div className="grid min-w-0 gap-1 break-words">
				<OperationActor
					type={request.creatorType}
					id={request.creatorId}
					name={requestSender(row, names)}
				/>
				{summary.origin.length ? (
					<Text as="p" role="label" tone="secondary">
						{summary.origin.join(" · ")}
					</Text>
				) : workItem ? (
					<Link href={`/work/items/${workItem.id}`} className="min-h-11 py-2">
						Open linked Work
					</Link>
				) : request.caseId ? (
					<Link
						href={`/work/cases/${request.caseId}`}
						className="min-h-11 py-2"
					>
						Linked work group
					</Link>
				) : request.projectId ? (
					<Link
						href={`/work/projects/${request.projectId}`}
						className="min-h-11 py-2"
					>
						Linked project
					</Link>
				) : request.creatorSessionId ? (
					<Text as="p" role="label" tone="secondary">
						Sent from an agent session
					</Text>
				) : request.creatorType !== "system" ? (
					<Text as="p" role="label" tone="secondary">
						Origin not recorded
					</Text>
				) : null}
			</div>
		);
		return { row, title, reasons, origin };
	});
	return (
		<PageSection aria-labelledby="interaction-urgent-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="interaction-urgent-title">
						Needs you now
					</SectionTitle>
					<SectionDescription>
						Open requests where an agent is blocked, needs you to act, or is
						about to take a risky action.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<DataTable
				data={data}
				rowKey={({ row }) => row.request.id}
				scrollLabel="Requests that need you now"
				columns={[
					{
						header: "Request",
						accessor: "title",
						cellClassName: "whitespace-normal",
					},
					{
						header: "Why",
						accessor: "reasons",
						cellClassName: "whitespace-normal",
					},
					{
						header: "From",
						accessor: "origin",
						cellClassName: "whitespace-normal",
					},
				]}
				rowActions={({ row }) => requestRowActions(row)}
				rowActionsLabel={({ row }) => requestRowActionsLabel(row)}
				collectionItem={({ row, title, reasons, origin }) => (
					<li className="grid min-w-0 gap-2 px-3 py-3">
						<div className="flex items-start justify-between gap-3">
							<div className="min-w-0 break-words">{title}</div>
							<RequestRowMenu row={row} />
						</div>
						{reasons}
						{origin}
					</li>
				)}
			/>
		</PageSection>
	);
}

type WorkQuestionsView = {
	view: "inbox" | "outbox" | "audit";
	state: "open" | "all";
};

/** Work → Needs you → Questions: requests for input, yours and others'. */
export function WorkInteractionsPage({
	search,
	onSearchChange,
}: {
	search: WorkQuestionsView;
	onSearchChange: (next: WorkQuestionsView) => void;
}) {
	const client = useQueryClient();
	const paging = useCursorPaging<{ at: string; id: string }>();
	const listView = search.view;
	useEffect(() => {
		paging.reset();
	}, [listView, search.state]);
	const setListView = (view: WorkQuestionsView["view"]) =>
		onSearchChange({ view, state: search.state });
	const [interactionFormOpen, setInteractionFormOpen] = useState(false);
	const groups = useExpandedGroups();
	const interactionOptions = workInteractionsQueryOptions(
		paging.cursor,
		listView,
		search.state === "open" ? ["open"] : undefined,
	);
	const query = useQuery(interactionOptions);
	const urgentQuery = useQuery({
		...workUrgentInteractionsQueryOptions(),
		enabled: listView === "inbox",
	});
	const queueRows = query.data?.data ?? [];
	const closedIds = new Set(
		queueRows
			.filter((row) => row.effectiveState !== "open")
			.map((row) => row.request.id),
	);
	const urgentRows =
		listView === "inbox"
			? (urgentQuery.data?.data ?? []).filter(
					(row) =>
						row.effectiveState === "open" && !closedIds.has(row.request.id),
				)
			: [];
	const urgentIds = new Set(urgentRows.map((row) => row.request.id));
	const visibleRows = queueRows.filter((row) => !urgentIds.has(row.request.id));
	const names = useWorkPrincipalNames(
		(queueRows[0] ?? urgentRows[0])?.request.orgId,
	);
	const create = useMutation({
		mutationFn: (value: z.output<typeof interactionRequestSchema>) =>
			osApi.workInteractions.create({
				...(value.contextType === "work_item"
					? { workItemId: value.contextId }
					: value.contextType === "case"
						? { caseId: value.contextId }
						: { projectId: value.contextId }),
				kind: value.kind,
				subject: value.subject,
				...(value.reason ? { reason: value.reason } : {}),
				prompt: value.prompt,
				requestedFrom: { type: value.targetType, id: value.targetId },
				metadata: {},
			}),
		onSuccess: async (_result, value) => {
			form.setFieldValue("subject", "");
			form.setFieldValue("reason", "");
			form.setFieldValue("prompt", "");
			paging.reset();
			setListView("outbox");
			setInteractionFormOpen(false);
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workInteractions() }),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
				...(value.contextType === "work_item"
					? [
							client.invalidateQueries({
								queryKey: workItemReadinessQueryOptions(value.contextId)
									.queryKey,
							}),
						]
					: []),
			]);
		},
	});
	const form = useZodForm({
		schema: interactionRequestSchema,
		defaultValues: {
			contextType: "work_item",
			contextId: "",
			kind: "question",
			subject: "",
			reason: "",
			prompt: "",
			targetType: "user",
			targetId: "",
		},
		validateOn: "submit",
		onSubmit: ({ value }) => create.mutate(value),
	});
	const kind = useStore(form.store, (state) => state.values.kind);
	const contextType = useStore(form.store, (state) => state.values.contextType);
	const targetType = useStore(form.store, (state) => state.values.targetType);
	// A chosen id belongs to one kind; clear it when the kind changes.
	useEffect(() => {
		form.setFieldValue("contextId", "");
	}, [contextType, form]);
	useEffect(() => {
		form.setFieldValue("targetId", "");
	}, [targetType, form]);
	const workItemPicker = useWorkItemOptions();
	const epicOptions = useEpicOptions();
	const projectOptions = useProjectOptions();
	const contextPicker =
		contextType === "work_item"
			? workItemPicker
			: contextType === "case"
				? epicOptions
				: projectOptions;
	const targetOptions = usePrincipalOptions(targetType);
	const currentRows = visibleRows.filter(
		(row) => row.effectiveState !== "expired",
	);
	const expiredRows = visibleRows.filter(
		(row) => row.effectiveState === "expired",
	);
	const toTableRows = (rows: InteractionRow[]) =>
		requestRows(rows, groups, listView === "inbox").map(
			({ row, earlierCount }) => {
				const { request, effectiveState, workItem, responseCount } = row;
				const sender = requestSender(row, names);
				const context = (
					<Text as="p" role="label" tone="secondary" className="break-words">
						{interactionContextLabel(request, {
							workItemTitle: workItem?.title,
							epicTitle: epicOptions.options.find(
								(option) => option.value === request.caseId,
							)?.label,
							projectName: projectOptions.options.find(
								(option) => option.value === request.projectId,
							)?.label,
						})}{" "}
						· {sentenceCase(request.kind)}
					</Text>
				);
				const target = (
					<span
						title={workPrincipalTooltip(
							request.requestedFromType,
							request.requestedFromId,
							names,
						)}
					>
						{namedWorkPrincipal(
							request.requestedFromType,
							request.requestedFromId,
							names,
						)}
					</span>
				);
				const toggle = (
					<EarlierTurnsToggle
						count={earlierCount}
						expanded={groups.isExpanded(request.id)}
						onToggle={() => groups.toggle(request.id)}
					/>
				);
				return {
					row,
					context,
					target,
					toggle,
					sender,
					responseCount,
					state: requestStatus(request, effectiveState),
				};
			},
		);
	const columns: TableColumn<ReturnType<typeof toTableRows>[number]>[] = [
		{
			header: "Request",
			cellClassName: "whitespace-normal",
			accessor: ({ row, context, toggle }) => (
				<>
					<Link variant="record" href={requestHref(row.request.id)}>
						{interactionSubject(row.request)}
					</Link>
					{context}
					{toggle}
				</>
			),
		},
		{ header: "State", accessor: "state" },
		{ header: "From", accessor: "sender" },
		{ header: "Target", accessor: "target" },
		{ header: "Responses", accessor: "responseCount" },
	];
	const requestTable = (rows: InteractionRow[], label: string) => (
		<DataTable
			data={toTableRows(rows)}
			columns={columns}
			rowKey={({ row }) => row.request.id}
			rowActions={({ row }) => requestRowActions(row)}
			rowActionsLabel={({ row }) => requestRowActionsLabel(row)}
			scrollLabel={label}
			collectionItem={({
				row,
				context,
				target,
				toggle,
				sender,
				responseCount,
				state,
			}) => (
				<li
					className="grid min-w-0 gap-1 px-3 py-2"
					data-mobile-interaction-row
				>
					<div className="flex min-w-0 items-center justify-between gap-2">
						<Link
							variant="record"
							href={requestHref(row.request.id)}
							className="flex min-h-11 min-w-0 flex-1 items-center py-1 font-medium leading-snug"
						>
							<span className="line-clamp-2 break-words">
								{interactionSubject(row.request)}
							</span>
						</Link>
						{state}
						<RequestRowMenu row={row} />
					</div>
					{context}
					<Text as="p" role="label" tone="secondary" className="truncate">
						From {sender} · To {target} ·{" "}
						{responseCount === 1 ? "1 response" : `${responseCount} responses`}
					</Text>
					{toggle}
				</li>
			)}
		/>
	);
	const activeView =
		listView === "inbox"
			? {
					title: "Assigned to me",
					description:
						"Requests addressed to you. Open a record to review or respond.",
				}
			: listView === "outbox"
				? {
						title: "Requested by me",
						description:
							"Requests you sent. Open a record to see the recipient and any response.",
					}
				: {
						title: "Organization requests",
						description:
							search.state === "open"
								? "Open requests across your organization. Check the recipient to see who can respond."
								: "Requests across your organization, including past responses.",
					};
	return (
		<ListLayout
			filters={
				<div className="flex flex-wrap gap-2">
					<KumoTabs
						variant="underline"
						aria-label="Request view"
						value={listView}
						onValueChange={(value) => {
							paging.reset();
							setListView(value as "inbox" | "outbox" | "audit");
						}}
						tabs={[
							{ value: "inbox", label: "Assigned to me" },
							{ value: "outbox", label: "Requested by me" },
							{ value: "audit", label: "Organization" },
						]}
					/>
					<KumoTabs
						aria-label="Status"
						value={search.state}
						onValueChange={(state) => {
							paging.reset();
							onSearchChange({
								view: listView,
								state: state === "open" ? "open" : "all",
							});
						}}
						tabs={[
							{ value: "open", label: "Open" },
							{ value: "all", label: "All" },
						]}
					/>
				</div>
			}
			toolbar={
				<Button
					variant={interactionFormOpen ? "outline" : "default"}
					onClick={() => setInteractionFormOpen((open) => !open)}
					aria-expanded={interactionFormOpen}
					aria-controls="ask-for-input-form"
				>
					{interactionFormOpen ? "Close form" : "Ask for input"}
				</Button>
			}
		>
			{interactionFormOpen ? (
				<PageSection
					id="ask-for-input-form"
					aria-labelledby="ask-for-input-title"
				>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle id="ask-for-input-title">
								Ask for input
							</SectionTitle>
							<SectionDescription>
								Pick what the request is about and who should answer it.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<Surface className="p-4">
						<form
							className="grid gap-3 md:grid-cols-2"
							onSubmit={(event) => {
								event.preventDefault();
								event.stopPropagation();
								void form.handleSubmit();
							}}
						>
							<FormField
								form={form}
								name="contextType"
								label="What is it about?"
							>
								{(field, meta) => (
									<FormSelect field={field} {...meta}>
										<SelectItem value="work_item">Work Item</SelectItem>
										<SelectItem value="case">Work group</SelectItem>
										<SelectItem value="project">Project</SelectItem>
									</FormSelect>
								)}
							</FormField>
							<FormField
								form={form}
								name="kind"
								label="What are you asking for?"
							>
								{(field, meta) => (
									<FormSelect field={field} {...meta}>
										{["question", "input", "handoff", "coordination"].map(
											(value) => (
												<SelectItem key={value} value={value}>
													{sentenceCase(value)}
												</SelectItem>
											),
										)}
									</FormSelect>
								)}
							</FormField>
							<FormField
								form={form}
								name="targetType"
								label="Who should answer?"
							>
								{(field, meta) => (
									<FormSelect field={field} {...meta}>
										<SelectItem value="user">User</SelectItem>
										<SelectItem value="tedi">Tedi</SelectItem>
										<SelectItem value="external_agent">
											Connected agent
										</SelectItem>
									</FormSelect>
								)}
							</FormField>
							<FormField
								form={form}
								name="contextId"
								label={
									contextType === "work_item"
										? "Work Item"
										: contextType === "case"
											? "Work group"
											: "Project"
								}
							>
								{(field) => (
									<FormPicker
										key={contextType}
										field={field}
										label={`Choose ${contextType === "work_item" ? "a Work Item" : contextType === "case" ? "a work group" : "a project"}`}
										options={contextPicker.options}
										status={contextPicker.status}
										onRetry={contextPicker.retry}
										onSearch={
											contextType === "work_item"
												? workItemPicker.onSearch
												: undefined
										}
									/>
								)}
							</FormField>
							<FormField
								form={form}
								name="targetId"
								label={
									targetType === "user"
										? "Person to ask"
										: targetType === "tedi"
											? "Tedi to ask"
											: "Agent to ask"
								}
							>
								{(field) => (
									<FormPicker
										key={targetType}
										field={field}
										label={`Choose ${targetType === "user" ? "a person" : targetType === "tedi" ? "a tedi" : "an agent"}`}
										options={targetOptions}
									/>
								)}
							</FormField>
							{(
								[
									["subject", "Subject"],
									["reason", "Why it needs them (one line)"],
								] as const
							).map(([name, label]) => (
								<FormField key={name} form={form} name={name} label={label}>
									{(field, meta) => <FormInput field={field} {...meta} />}
								</FormField>
							))}
							<FormField form={form} name="prompt" label="Prompt">
								{(field, meta) => <FormTextarea field={field} {...meta} />}
							</FormField>
							<Button disabled={create.isPending} type="submit">
								Create {sentenceCase(kind)}
							</Button>
							<MutationError error={create.error} />
						</form>
					</Surface>
				</PageSection>
			) : null}
			{listView === "inbox" && urgentQuery.isError && (
				<WorkReadFailure
					title="Urgent requests unavailable"
					error={urgentQuery.error}
					onRetry={() => urgentQuery.refetch()}
					retrying={urgentQuery.isFetching}
				/>
			)}
			<NeedsYouNowSection rows={urgentRows} names={names} />
			<PageSection aria-labelledby="interaction-queue-title">
				<SectionHeader>
					<SectionHeading>
						<SectionTitle id="interaction-queue-title">
							{activeView.title}
						</SectionTitle>
						<SectionDescription>{activeView.description}</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{query.isPending ? (
					<WorkListSkeleton />
				) : query.isError ? (
					<WorkReadFailure
						title="Requests unavailable"
						error={query.error}
						onRetry={() => query.refetch()}
						retrying={query.isFetching}
					/>
				) : visibleRows.length === 0 ? (
					<WorkEmpty
						title={
							listView === "inbox"
								? urgentRows.length
									? "No other requests assigned to you"
									: "Nothing assigned to you"
								: listView === "outbox"
									? "No requests from you"
									: search.state === "open"
										? "No open organization requests"
										: "No organization requests"
						}
						description={
							listView === "inbox" && search.state === "all"
								? "Open Requested by me to see requests you sent."
								: listView !== "outbox" && search.state === "open"
									? "Choose All to see past requests."
									: "Choose Ask for input to send a request."
						}
					/>
				) : (
					<>
						{currentRows.length > 0 && requestTable(currentRows, "Requests")}
						{expiredRows.length > 0 && (
							<>
								<Text as="h3" role="section">
									Expired requests
								</Text>
								{requestTable(expiredRows, "Expired requests")}
							</>
						)}
					</>
				)}
				{query.data?.hasMore ? (
					<PageControls
						label="request"
						hasPrevious={paging.hasPrevious}
						hasNext={Boolean(query.data.nextCursor)}
						onPrevious={paging.reset}
						onBack={paging.previous}
						onNext={() => {
							if (query.data?.nextCursor) paging.next(query.data.nextCursor);
						}}
					/>
				) : paging.hasPrevious ? (
					<PageControls
						label="request"
						hasPrevious
						hasNext={false}
						onPrevious={paging.reset}
						onBack={paging.previous}
						onNext={() => undefined}
					/>
				) : null}
			</PageSection>
		</ListLayout>
	);
}

const questionsHref = workHref({ tab: "needs-you", type: "questions" });

function RequestBack() {
	return <PageBack render={<Link href={questionsHref} />}>Questions</PageBack>;
}

function RequestSkeleton() {
	return (
		<Skeleton
			className="h-60 w-full"
			role="status"
			aria-label="Loading request"
		/>
	);
}

export function WorkInteractionPending() {
	return (
		<DetailLayout
			back={<RequestBack />}
			isPending
			summary={<Skeleton className="h-36 w-full" />}
		>
			<RequestSkeleton />
		</DetailLayout>
	);
}

export function WorkInteractionPage({ requestId }: { requestId: string }) {
	const visibilityRef = usePushConversation<HTMLElement>(
		`work-interaction:${requestId}`,
	);
	const query = useQuery({
		...workInteractionDetailQueryOptions(requestId),
		...workRefreshOptions,
	});
	const detail = query.data;
	const request = detail?.request;
	const names = useWorkPrincipalNames(request?.orgId);
	const draft = latestDraftOf(detail);
	const title = request ? interactionSubject(request) : undefined;
	useDocumentTitle(title ? `${title} · Needs you` : "Needs you · Work");

	const notFound = isNotFoundError(query.error);
	return (
		<DetailLayout
			ref={visibilityRef}
			back={<RequestBack />}
			title={title}
			isPending={query.isPending}
			error={
				!request && !query.isPending ? (
					notFound || !query.error ? (
						<WorkEmpty
							title="Request not found"
							description="Go back to Questions to open another request."
						/>
					) : (
						<WorkReadFailure
							title="Request unavailable"
							error={query.error}
							onRetry={() => query.refetch()}
							retrying={query.isFetching}
						/>
					)
				) : undefined
			}
			status={detail && requestStatus(detail.request, detail.effectiveState)}
			meta={request && <li>{sentenceCase(request.kind)}</li>}
			menu={request && <CopyRequestLink id={request.id} />}
			menuLabel="Request actions"
			summaryLabel="Request details"
			summary={
				request ? (
					<DetailFacts>
						<DetailFact label="Requested from">
							{namedWorkPrincipal(
								request.requestedFromType,
								request.requestedFromId,
								names,
							)}
						</DetailFact>
						{request.workItemId ? (
							<DetailFact label="Work Item">
								<Link href={`/work/items/${request.workItemId}`}>
									Open linked Work
								</Link>
							</DetailFact>
						) : request.caseId ? (
							<DetailFact label="Work group">
								<Link href={`/work/cases/${request.caseId}`}>
									Open work group
								</Link>
							</DetailFact>
						) : request.projectId ? (
							<DetailFact label="Project">
								<Link href={`/work/projects/${request.projectId}`}>
									Open project
								</Link>
							</DetailFact>
						) : null}
						<DetailFact label="Request ID">
							<CopyableId value={request.id} label="request ID" />
						</DetailFact>
					</DetailFacts>
				) : query.isPending ? (
					<Skeleton className="h-36 w-full" />
				) : undefined
			}
		>
			{request ? (
				<div className="feed-deck fd-deck mx-auto grid w-full min-w-0">
					<WorkInteractionDecisionCard
						deliveryText={answerDeliveryLine(request.metadata)?.text}
						requestId={requestId}
						pageTitle={title}
						askedBy={names.get(`${request.creatorType}:${request.creatorId}`)}
						drafterName={
							draft ? names.get(`tedi:${draft.drafterId}`) : undefined
						}
					/>
				</div>
			) : query.isPending ? (
				<RequestSkeleton />
			) : null}
		</DetailLayout>
	);
}
