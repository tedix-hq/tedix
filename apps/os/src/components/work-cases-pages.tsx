import {
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useContext, useMemo, useRef, useState } from "react";
import { WorkActorOwnerContext } from "@/components/work-actor-avatar";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DateOnlyPicker } from "@/components/kumo/date-picker";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { Input } from "@/components/kumo/input";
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
import { Meter } from "@/components/kumo/meter";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import {
	CopyableId,
	DetailFact,
	DetailFacts,
	DetailLayout,
	ListLayout,
} from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { copyText } from "@/hooks/use-copy-text";
import { useDocumentTitle } from "@/lib/use-document-title";
import { WORK_CASE_TABS, type WorkCaseTab } from "@/lib/work-route-search";
import type { WorkCase } from "@tedix/api-contract/schemas/work-cases";
import { paceLabel } from "@/components/work-dashboard-app";
import {
	Collection,
	PageBack,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { osApi } from "@/lib/api";
import { orpcErrorCode } from "@/lib/orpc-error";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteDate, absoluteTime, formatDateTime } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { WaveChart } from "@/lib/work-wave-chart";
import type { WorkWave } from "@/lib/work-wave-bars";
import { membersListQueryOptions } from "@/lib/query-options/admin";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import {
	workCaseDetailQueryOptions,
	workCaseListQueryOptions,
	workItemDetailQueryOptions,
	workItemListQueryOptions,
	workItemsReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	WORK_ITEM_STATE_LABELS,
	WORK_ITEM_STATE_VARIANTS,
	workItemState,
	type WorkItemState,
} from "@/components/work-item-state";
import {
	OperationActor,
	OperationPicker,
	MutationError,
	useCursorPaging,
	PageControls,
} from "./work-operations-shared";

const CASE_STAGES = [
	"investigating",
	"planning",
	"executing",
	"monitoring",
	"closed",
] as const;

/** Plain names for an epic's stage; the stored values stay as they are. */
export const WORK_STREAM_STAGE_LABELS = {
	investigating: "Investigating",
	planning: "Planning",
	executing: "Executing",
	monitoring: "Monitoring",
	closed: "Closed",
} as const satisfies Record<(typeof CASE_STAGES)[number], string>;

function stageVariant(stage: (typeof CASE_STAGES)[number]) {
	if (stage === "closed") return "outline" as const;
	if (stage === "executing") return "success" as const;
	return "secondary" as const;
}

function StageBadge({
	stage,
	className,
}: {
	stage: (typeof CASE_STAGES)[number];
	className?: string;
}) {
	return (
		<Badge variant={stageVariant(stage)} className={className}>
			{WORK_STREAM_STAGE_LABELS[stage]}
		</Badge>
	);
}

function DueDate({ at }: { at: string }) {
	return (
		<time dateTime={at} title={absoluteTime(at)}>
			Due {absoluteDate(at)}
		</time>
	);
}

/** Plain names for an epic's kind, in the order the create form offers them. */
const WORK_EPIC_KIND_LABELS = {
	delivery: "Deliverable",
	investigation: "Investigation",
	incident: "Incident",
	customer: "Customer",
	opportunity: "Opportunity",
	legal: "Legal",
	operations: "Operations",
	other: "Other",
} as const;
type WorkEpicKind = keyof typeof WORK_EPIC_KIND_LABELS;
const EPIC_KIND_OPTIONS = Object.entries(WORK_EPIC_KIND_LABELS).map(
	([value, label]) => ({ value, label }),
);

const caseFormSchema = z.object({
	title: z.string().trim().min(1, "Give the work group a name."),
});

const deliveryFormSchema = z.object({
	targetDate: z.string().trim(),
	proofRef: z
		.string()
		.trim()
		.max(2_000, "Keep the proof under 2,000 characters."),
});

type EpicDelivery = {
	targetResolutionAt: string | null;
	proofRef: string | null;
};

/** An epic is the dated checkpoint: who answers for it, when, and the proof. */
function EpicDelivery({
	record,
	isPending,
	onSave,
}: {
	record: EpicDelivery;
	isPending: boolean;
	onSave: (value: {
		targetResolutionAt: string | null;
		proofRef: string | null;
	}) => void;
}) {
	const form = useZodForm({
		schema: deliveryFormSchema,
		defaultValues: {
			targetDate: record.targetResolutionAt?.slice(0, 10) ?? "",
			proofRef: record.proofRef ?? "",
		},
		validateOn: "submit",
		onSubmit: ({ value }) =>
			onSave({
				// Keep the stored time when the day did not change.
				targetResolutionAt: !value.targetDate
					? null
					: record.targetResolutionAt?.startsWith(value.targetDate)
						? record.targetResolutionAt
						: `${value.targetDate}T00:00:00.000Z`,
				proofRef: value.proofRef || null,
			}),
	});
	return (
		<PageSection data-epic-delivery>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Delivery</SectionTitle>
					<SectionDescription>
						When this work group is due and where its result can be checked.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<form
				className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-end"
				data-epic-delivery-form
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void form.handleSubmit();
				}}
			>
				<FormField form={form} name="targetDate" label="Target date" optional>
					{(field, meta) => (
						<DateOnlyPicker
							id={meta.id}
							aria-label="Target date"
							aria-invalid={meta.invalid}
							aria-describedby={meta.errorId ?? meta.descriptionId}
							value={field.state.value}
							onChange={field.handleChange}
							onBlur={field.handleBlur}
						/>
					)}
				</FormField>
				<FormField
					form={form}
					name="proofRef"
					label="Delivery evidence"
					optional
				>
					{(field, meta) => (
						<FormInput
							field={field}
							{...meta}
							placeholder="Link or reference to the result"
						/>
					)}
				</FormField>
				<Button type="submit" disabled={isPending}>
					{isPending ? "Saving…" : "Save"}
				</Button>
			</form>
		</PageSection>
	);
}

/** Project names by id, from the shared Projects read. */
function useProjectNames() {
	const portfolio = useQuery(projectPortfolioQueryOptions());
	return useMemo(
		() =>
			new Map(
				(portfolio.data?.data ?? []).map((row) => [
					row.project.id,
					row.project.name,
				]),
			),
		[portfolio.data],
	);
}

/** Owner/admin action: move the epic to another non-archived project. */
function MoveEpicToProject({
	open,
	onOpenChange,
	currentProjectId,
	projectOptions,
	isPending,
	error,
	onMove,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	currentProjectId: string | null;
	projectOptions: { value: string; label: string }[];
	isPending: boolean;
	error: unknown;
	onMove: (projectId: string, onDone: () => void) => void;
}) {
	const [projectId, setProjectId] = useState("");
	const options = projectOptions.filter(
		(option) => option.value !== currentProjectId,
	);
	const conflict = orpcErrorCode(error) === "CONFLICT";
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title="Move to project"
			description="The work group takes the new project's objective. Linked Work Items keep their own projects and history."
			confirmLabel="Move"
			pendingLabel="Moving…"
			isPending={isPending}
			confirmDisabled={!projectId}
			error={
				conflict
					? new Error(
							"This work group changed and has been reloaded. Choose the project again.",
						)
					: error
			}
			onConfirm={() =>
				onMove(projectId, () => {
					onOpenChange(false);
					setProjectId("");
				})
			}
		>
			<OperationPicker
				label="Choose a project"
				options={options}
				value={projectId}
				onSelect={setProjectId}
			/>
		</ConfirmDialog>
	);
}

function NewWorkStreamForm({
	projects,
	onCreated,
}: {
	projects: ReadonlyMap<string, string>;
	onCreated: () => Promise<void>;
}) {
	const currentUserId = useContext(WorkActorOwnerContext);
	const context = useOsOperationalContext();
	const organizationId = context.data?.organization?.id ?? "";
	const members = useQuery({
		...membersListQueryOptions({ organizationId, limit: 100, offset: 0 }),
		enabled: Boolean(organizationId),
	});
	const [ownerId, setOwnerId] = useState(currentUserId ?? "");
	const [projectId, setProjectId] = useState("");
	const [kind, setKind] = useState<WorkEpicKind>("other");
	const create = useMutation({
		mutationFn: (value: z.output<typeof caseFormSchema>) =>
			osApi.workItems.createCase({
				title: value.title,
				kind,
				accountableOwnerType: "user",
				accountableOwnerId: ownerId || currentUserId || "",
				...(projectId ? { projectId } : {}),
			}),
		onSuccess: async () => {
			form.reset();
			setProjectId("");
			setKind("other");
			await onCreated();
		},
	});
	const form = useZodForm({
		schema: caseFormSchema,
		defaultValues: { title: "" },
		validateOn: "submit",
		onSubmit: ({ value }) => create.mutate(value),
	});
	const ownerOptions = (members.data?.data ?? []).map((member) => ({
		value: member.descopeUserId,
		label: member.name || member.email,
	}));
	const projectOptions = [...projects]
		.map(([value, label]) => ({ value, label }))
		.sort((a, b) => a.label.localeCompare(b.label));
	return (
		<Surface className="p-4">
			<form
				className="grid gap-3 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end"
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					void form.handleSubmit();
				}}
			>
				<FormField form={form} name="title" label="Name">
					{(field, meta) => <FormInput field={field} {...meta} />}
				</FormField>
				<div className="grid min-w-0 gap-1">
					<Text as="span" role="label" tone="secondary">
						Kind
					</Text>
					<OperationPicker
						label="Choose kind"
						options={EPIC_KIND_OPTIONS}
						value={kind}
						onSelect={(value) => setKind(value as WorkEpicKind)}
					/>
				</div>
				<div className="grid min-w-0 gap-1">
					<Text as="span" role="label" tone="secondary">
						Owner
					</Text>
					<OperationPicker
						label="Choose owner"
						options={ownerOptions}
						value={ownerId}
						onSelect={setOwnerId}
					/>
				</div>
				<div className="grid min-w-0 gap-1">
					<Text as="span" role="label" tone="secondary">
						Project (optional)
					</Text>
					<OperationPicker
						label="Choose project"
						options={projectOptions}
						value={projectId}
						onSelect={setProjectId}
					/>
				</div>
				<Button
					type="submit"
					disabled={create.isPending || !(ownerId || currentUserId)}
				>
					{create.isPending ? "Creating…" : "Create"}
				</Button>
			</form>
			<MutationError error={create.error} />
		</Surface>
	);
}

export function WorkCasesPage() {
	useOsFormattingPreferences();
	const client = useQueryClient();
	const paging = useCursorPaging<{ at: string; id: string }>();
	const caseListOptions = workCaseListQueryOptions({
		limit: 50,
		...(paging.cursor ? { cursor: paging.cursor } : {}),
	});
	const query = useQuery(caseListOptions);
	const projects = useProjectNames();
	const [caseFormOpen, setCaseFormOpen] = useState(false);
	const records = query.data?.data ?? [];
	const anyDue = records.some((record) => record.targetResolutionAt);
	const context = (record: WorkCase) =>
		[
			record.projectId ? projects.get(record.projectId) : null,
			record.kind === "other" ? null : WORK_EPIC_KIND_LABELS[record.kind],
		]
			.filter(Boolean)
			.join(" · ");
	const href = (record: WorkCase) => `/work/cases/${record.id}`;
	const columns: TableColumn<WorkCase>[] = [
		{
			header: "Work group",
			accessor: (record) => (
				<>
					<Link variant="record" href={href(record)}>
						{record.title}
					</Link>
					{context(record) ? (
						<Text as="p" role="label" tone="secondary">
							{context(record)}
						</Text>
					) : null}
				</>
			),
			width: "40%",
			cellClassName: "whitespace-normal wrap-anywhere",
		},
		{
			header: "Stage",
			accessor: (record) => <StageBadge stage={record.stage} />,
		},
		{
			header: "Owner",
			accessor: (record) => (
				<OperationActor
					type={record.accountableOwnerType}
					id={record.accountableOwnerId}
				/>
			),
		},
		...(anyDue
			? [
					{
						header: "Due",
						accessor: (record: WorkCase) =>
							record.targetResolutionAt ? (
								<DueDate at={record.targetResolutionAt} />
							) : null,
						cellClassName: "tabular-nums",
					},
				]
			: []),
	];
	return (
		<ListLayout
			toolbar={
				<>
					<Text tone="secondary">
						Related Work Items grouped around a deliverable, investigation or
						incident. A group can span projects and has one owner and a target
						date.
					</Text>
					<Button
						variant={caseFormOpen ? "outline" : "default"}
						onClick={() => setCaseFormOpen((open) => !open)}
						aria-expanded={caseFormOpen}
						aria-controls="open-case-form"
					>
						{caseFormOpen ? "Cancel" : "New work group"}
					</Button>
				</>
			}
		>
			{caseFormOpen ? (
				<PageSection id="open-case-form" aria-label="New work group">
					<NewWorkStreamForm
						projects={projects}
						onCreated={async () => {
							setCaseFormOpen(false);
							paging.reset();
							await client.invalidateQueries({
								queryKey: osQueryKeys.workCases(),
							});
						}}
					/>
				</PageSection>
			) : null}
			<PageSection aria-label="Work groups">
				{query.isError ? (
					<WorkReadFailure
						title="Work groups unavailable"
						error={query.error}
						onRetry={() => query.refetch({ cancelRefetch: false })}
						retrying={query.isFetching}
					/>
				) : (
					<DataTable
						data={records}
						columns={columns}
						rowKey="id"
						isLoading={query.isPending}
						emptyTitle="No work groups yet"
						emptyMessage="Select New work group to start one when a piece of work will need several Work Items."
						loadingRows={3}
						scrollLabel="Work groups"
						tableClassName="table-fixed min-w-[36rem]"
						rowActions={(record) => (
							<>
								<DropdownMenuLinkItem render={<Link href={href(record)} />}>
									Open
								</DropdownMenuLinkItem>
								<DropdownMenuItem
									onClick={() =>
										void copyLink(`${window.location.origin}${href(record)}`)
									}
								>
									Copy link
								</DropdownMenuItem>
							</>
						)}
						rowActionsLabel={(record) => `Actions for ${record.title}`}
						collectionLabel="Work groups"
						collectionItem={(record) => (
							<li className="flex min-w-0 items-start" data-mobile-case-row>
								<Link
									variant="collection"
									href={href(record)}
									className="min-w-0 flex-1 flex-col items-start! gap-1 py-3 ps-4 pe-2"
								>
									<span className="flex w-full min-w-0 items-start justify-between gap-3">
										<span className="line-clamp-2 font-medium wrap-anywhere">
											{record.title}
										</span>
										<StageBadge stage={record.stage} className="shrink-0" />
									</span>
									{context(record) ? (
										<Text as="span" role="label" tone="secondary">
											{context(record)}
										</Text>
									) : null}
									<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-kumo-subtle type-tedix-label">
										<span className="min-w-0 max-w-full" data-mobile-case-owner>
											<OperationActor
												type={record.accountableOwnerType}
												id={record.accountableOwnerId}
											/>
										</span>
										{record.targetResolutionAt ? (
											<span className="tabular-nums" data-mobile-case-due>
												<DueDate at={record.targetResolutionAt} />
											</span>
										) : null}
									</span>
								</Link>
								<span className="shrink-0 pe-2 pt-3">
									<RowActionsMenu label={`Actions for ${record.title}`}>
										<DropdownMenuLinkItem render={<Link href={href(record)} />}>
											Open
										</DropdownMenuLinkItem>
										<DropdownMenuItem
											onClick={() =>
												void copyLink(
													`${window.location.origin}${href(record)}`,
												)
											}
										>
											Copy link
										</DropdownMenuItem>
									</RowActionsMenu>
								</span>
							</li>
						)}
					/>
				)}
				<PageControls
					hasPrevious={paging.hasPrevious}
					hasNext={Boolean(query.data?.nextCursor)}
					onPrevious={paging.reset}
					onBack={paging.previous}
					onNext={() => {
						if (query.data?.nextCursor) paging.next(query.data.nextCursor);
					}}
				/>
			</PageSection>
		</ListLayout>
	);
}

async function copyLink(value: string, done = "Link copied") {
	if (await copyText(value)) toast.success(done);
	else toast.warning("Copy it by hand; the clipboard is blocked");
}

/** Typed text shorter than this lists the project's tasks instead of searching. */
const TASK_SEARCH_MIN = 2;

/** Tasks to offer for attaching: the project's own, or a title search across the organization. */
function useTaskOptions(
	projectId: string | null,
	search: string,
	attached: ReadonlySet<string>,
) {
	const text = search.trim();
	const searching = text.length >= TASK_SEARCH_MIN;
	const tasks = useQuery(
		workItemListQueryOptions({
			limit: 20,
			...(searching ? { titleContains: text } : {}),
			...(!searching && projectId ? { projectId } : {}),
		}),
	);
	return (tasks.data?.data ?? [])
		.filter((item) => !attached.has(item.id))
		.map((item) => ({ value: item.id, label: item.title }));
}

/** Titles of the attached tasks on this page, read one by one (the page is bounded). */
function useTaskTitles(ids: readonly string[]) {
	const reads = useQueries({
		queries: ids.map((id) => workItemDetailQueryOptions(id)),
	});
	return new Map(
		ids.map(
			(id, index) =>
				[
					id,
					{
						title: reads[index]?.data?.workItem?.title ?? null,
						disposition: reads[index]?.data?.workItem?.disposition,
					},
				] as const,
		),
	);
}

/** Each item's state, from the disposition, Work map Attempt and readiness its own page reads. */
function useTaskStates(
	items: ReadonlyMap<
		string,
		{ disposition: Parameters<typeof workItemState>[0]["disposition"] }
	>,
) {
	const ids = [...items.keys()];
	const map = useQuery(workMapQueryOptions(12));
	const readiness = useQuery({
		...workItemsReadinessQueryOptions(ids),
		enabled: ids.length > 0,
	});
	const attempts = new Map(
		(map.data?.items ?? []).map((item) => [item.id, item.attemptState]),
	);
	const checks = new Map(
		(readiness.data?.data ?? []).map((row) => [row.workItem.id, row.readiness]),
	);
	return new Map<string, WorkItemState | null>(
		ids.map((id) => [
			id,
			workItemState({
				disposition: items.get(id)?.disposition,
				attemptState: attempts.get(id),
				readiness: checks.get(id),
			}),
		]),
	);
}

/** Finished of total (cancelled apart) and pace, computed like the Engineering dashboard. */
function EpicProgress({
	waves,
	openedAt,
	target,
}: {
	waves: readonly WorkWave[];
	openedAt: string;
	target: string | null;
}) {
	const cancelled = waves.filter(
		(wave) => wave.disposition === "cancelled",
	).length;
	const finished = waves.filter(
		(wave) => wave.disposition === "completed",
	).length;
	const total = waves.length - cancelled;
	const percent = total ? Math.round((finished / total) * 100) : 0;
	const pace = target ? paceLabel(openedAt, target, percent, Date.now()) : null;
	return (
		<PageSection aria-label="Progress" data-epic-progress>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text role="body">
					{total ? `${finished} of ${total} finished` : "No Work linked yet"}
					{cancelled ? ` · ${cancelled} cancelled` : ""}
				</Text>
				{pace && <Badge variant={pace.variant}>{pace.label}</Badge>}
			</div>
			<Meter label="Work group progress" hideLabel value={percent} />
		</PageSection>
	);
}

function EpicTimeline({ waves }: { waves: readonly WorkWave[] }) {
	const formatting = useOsFormattingPreferences();
	const formatDate = useMemo(
		() => (timestamp: number) =>
			formatDateTime(
				timestamp,
				{ dateStyle: "medium", timeStyle: "short" },
				formatting.locale ?? undefined,
			),
		[formatting],
	);
	const ongoing = waves.some(
		(wave) =>
			wave.startedAt && !wave.endedAt && wave.disposition === "accepted",
	);
	const now = useNow(ongoing, 60_000);
	return (
		<PageSection aria-label="Work Item timeline">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Work Item timeline</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{waves.some((wave) => wave.startedAt) ? (
				<WaveChart
					waves={waves}
					now={ongoing ? now : 0}
					label="Work Item timelines"
					formatDate={formatDate}
				/>
			) : (
				<Text tone="secondary">
					The timeline shows linked Work Items once they start.
				</Text>
			)}
		</PageSection>
	);
}

function CaseBack() {
	return (
		<PageBack render={<Link href="/work?tab=planned&plan=groups" />}>
			All work groups
		</PageBack>
	);
}

export function WorkCasePending() {
	return (
		<DetailLayout
			back={<CaseBack />}
			isPending
			summary={<Skeleton className="h-40 w-full rounded-lg" />}
		>
			<WorkListSkeleton label="Loading work group" />
		</DetailLayout>
	);
}

const WORK_CASE_TAB_LABELS = {
	overview: "Overview",
	items: "Work Items",
	comments: "Comments",
} as const satisfies Record<WorkCaseTab, string>;

type CaseItemRow = {
	id: string;
	workItemId: string;
	title: string;
	state: WorkItemState | null;
	rationale: string | null;
};

export function WorkCasePage({
	caseId,
	tab = "overview",
	onTabChange,
}: {
	caseId: string;
	tab?: WorkCaseTab;
	onTabChange?: (tab: WorkCaseTab) => void;
}) {
	const client = useQueryClient();
	const itemPaging = useCursorPaging<string>();
	const detailOptions = workCaseDetailQueryOptions(caseId, itemPaging.cursor);
	const query = useQuery({
		...detailOptions,
		refetchInterval: 60_000,
	});
	const projects = useProjectNames();

	const attachedIds = (query.data?.items.data ?? []).map(
		(item) => item.workItemId,
	);
	const taskDetails = useTaskTitles(attachedIds);
	const taskStates = useTaskStates(taskDetails);
	const [attachOpen, setAttachOpen] = useState(false);
	const attachTrigger = useRef<HTMLButtonElement>(null);
	const [taskSearch, setTaskSearch] = useState("");
	const [taskId, setTaskId] = useState("");
	const [taskLabel, setTaskLabel] = useState("");
	const [rationale, setRationale] = useState("");
	const taskOptions = useTaskOptions(
		query.data?.workCase.projectId ?? null,
		taskSearch,
		new Set(attachedIds),
	);
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: detailOptions.queryKey,
			}),
			client.invalidateQueries({
				queryKey: workCaseDetailQueryOptions(caseId).queryKey,
			}),
			client.invalidateQueries({ queryKey: osQueryKeys.workCases() }),
		]);
	const update = useMutation({
		mutationFn: (stage: (typeof CASE_STAGES)[number]) => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.updateCase({
				caseId,
				expectedVersion: query.data.workCase.version,
				stage,
			});
		},
		onSuccess: refresh,
	});
	const delivery = useMutation({
		mutationFn: (value: {
			targetResolutionAt: string | null;
			proofRef: string | null;
		}) => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.updateCase({
				caseId,
				expectedVersion: query.data.workCase.version,
				...value,
			});
		},
		onSuccess: refresh,
	});
	const attach = useMutation({
		mutationFn: () =>
			osApi.workItems.attachCaseWorkItem({
				caseId,
				workItemId: taskId,
				...(rationale.trim() ? { rationale: rationale.trim() } : {}),
			}),
		onSuccess: async () => {
			itemPaging.reset();
			await refresh();
			setAttachOpen(false);
		},
	});
	const authority = useOsOperationalContext().data?.authority;
	const canMove = authority?.role === "owner" || authority?.role === "admin";
	const detach = useMutation({
		mutationFn: (workItemId: string) =>
			osApi.workItems.detachCaseWorkItem({ caseId, workItemId }),
		onSuccess: async () => {
			itemPaging.reset();
			await refresh();
		},
	});
	const portfolio = useQuery(projectPortfolioQueryOptions());
	const projectOptions = (portfolio.data?.data ?? [])
		.filter((row) => !row.project.archivedAt)
		.map((row) => ({ value: row.project.id, label: row.project.name }));
	const move = useMutation({
		mutationFn: (projectId: string) => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.moveCase({
				caseId,
				projectId,
				expectedVersion: query.data.workCase.version,
			});
		},
		onSuccess: refresh,
		// A stale version means someone else changed the epic: show the latest.
		onError: (error) => {
			if (orpcErrorCode(error) === "CONFLICT") void refresh();
		},
	});
	const reopen = useMutation({
		mutationFn: () => {
			if (!query.data) throw new Error("Work group is not loaded");
			return osApi.workItems.reopenCase({
				caseId,
				expectedVersion: query.data.workCase.version,
				stage: "investigating",
			});
		},
		onSuccess: refresh,
		onError: (error) => {
			if (orpcErrorCode(error) === "CONFLICT") void refresh();
		},
	});
	const [comment, setComment] = useState("");
	const addComment = useMutation({
		mutationFn: (body: string) =>
			osApi.workItems.addCaseComment({ caseId, body }),
		onSuccess: async () => {
			setComment("");
			await refresh();
		},
	});
	const [moveOpen, setMoveOpen] = useState(false);
	const [removeOpen, setRemoveOpen] = useState(false);
	const [removeTarget, setRemoveTarget] = useState<CaseItemRow | null>(null);
	useDocumentTitle(
		query.data ? `${query.data.workCase.title} · Work` : "Work group",
	);
	if (query.isPending) return <WorkCasePending />;
	if (query.isError || !query.data)
		return (
			<DetailLayout
				back={<CaseBack />}
				error={
					<WorkReadFailure
						title="Work group unavailable"
						error={query.error}
						onRetry={() => query.refetch({ cancelRefetch: false })}
						retrying={query.isFetching}
					/>
				}
			/>
		);
	const record = query.data.workCase;
	const itemRows: CaseItemRow[] = query.data.items.data.map((item) => ({
		id: item.id,
		workItemId: item.workItemId,
		title: taskDetails.get(item.workItemId)?.title ?? "Work Item",
		state: taskStates.get(item.workItemId) ?? null,
		rationale: item.rationale,
	}));
	const counts: Partial<Record<WorkCaseTab, number>> = {
		items: itemRows.length,
		comments: query.data.notes.length,
	};
	const tabLabel = (value: WorkCaseTab) => {
		const count = counts[value];
		const more = value === "items" && query.data.items.nextCursor;
		return count
			? `${WORK_CASE_TAB_LABELS[value]} ${count}${more ? "+" : ""}`
			: WORK_CASE_TAB_LABELS[value];
	};
	const projectName = record.projectId ? projects.get(record.projectId) : null;
	const caseLink = `/work/cases/${record.id}`;
	const itemColumns: TableColumn<CaseItemRow>[] = [
		{
			header: "Work Item",
			accessor: (row) => (
				<Link
					variant="record"
					href={`/work/items/${row.workItemId}`}
					className="font-medium wrap-anywhere"
					data-case-task
				>
					{row.title}
				</Link>
			),
			width: "40%",
			cellClassName: "whitespace-normal",
		},
		{
			header: "Status",
			accessor: (row) =>
				row.state ? (
					<Badge
						variant={WORK_ITEM_STATE_VARIANTS[row.state]}
						data-work-item-state={row.state}
					>
						{WORK_ITEM_STATE_LABELS[row.state]}
					</Badge>
				) : null,
		},
		{
			header: "Why it belongs here",
			accessor: (row) => row.rationale ?? "",
			cellClassName: "whitespace-normal wrap-anywhere",
		},
	];
	const itemActions = (row: CaseItemRow) => (
		<>
			<DropdownMenuLinkItem
				render={<Link href={`/work/items/${row.workItemId}`} />}
			>
				Open
			</DropdownMenuLinkItem>
			{canMove ? (
				<DropdownMenuItem
					variant="destructive"
					data-remove-case-task
					onClick={() => {
						setRemoveTarget(row);
						setRemoveOpen(true);
					}}
				>
					Remove from work group
				</DropdownMenuItem>
			) : null}
		</>
	);

	return (
		<DetailLayout
			back={<CaseBack />}
			title={record.title}
			description={
				[
					projectName,
					record.kind === "other" ? null : WORK_EPIC_KIND_LABELS[record.kind],
				]
					.filter(Boolean)
					.join(" · ") || undefined
			}
			status={<StageBadge stage={record.stage} />}
			meta={
				record.targetResolutionAt ? (
					<li>
						<DueDate at={record.targetResolutionAt} />
					</li>
				) : null
			}
			menuLabel="More work group actions"
			menu={
				<>
					{canMove ? (
						<DropdownMenuItem onClick={() => setMoveOpen(true)}>
							Move to project
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem
						onClick={() =>
							void copyLink(`${window.location.origin}${caseLink}`)
						}
					>
						Copy link
					</DropdownMenuItem>
					<DropdownMenuItem
						onClick={() => void copyLink(record.id, "Work group ID copied")}
					>
						Copy work group ID
					</DropdownMenuItem>
				</>
			}
			tabs={
				<KumoTabs
					aria-label="Work group sections"
					variant="underline"
					value={tab}
					onValueChange={(value) => onTabChange?.(value as WorkCaseTab)}
					tabs={WORK_CASE_TABS.map((value) => ({
						value,
						label: tabLabel(value),
					}))}
				/>
			}
			summaryLabel="Work group summary"
			summary={
				<DetailFacts>
					<DetailFact label="Owner">
						<OperationActor
							type={record.accountableOwnerType}
							id={record.accountableOwnerId}
						/>
					</DetailFact>
					<DetailFact label="Target date">
						{record.targetResolutionAt ? (
							<time
								dateTime={record.targetResolutionAt}
								title={absoluteTime(record.targetResolutionAt)}
							>
								{absoluteDate(record.targetResolutionAt)}
							</time>
						) : (
							"No target date yet"
						)}
					</DetailFact>
					<DetailFact label="Delivery evidence">
						{!record.proofRef ? (
							"No evidence yet"
						) : /^https?:\/\//i.test(record.proofRef) ? (
							<Link href={record.proofRef}>{record.proofRef}</Link>
						) : (
							record.proofRef
						)}
					</DetailFact>
					<DetailFact label="Project">{projectName ?? "No project"}</DetailFact>
					<DetailFact label="Opened">
						<time
							dateTime={record.openedAt}
							title={absoluteTime(record.openedAt)}
						>
							{absoluteDate(record.openedAt)}
						</time>
					</DetailFact>
					<DetailFact label="ID">
						<CopyableId value={record.id} label="work group ID" />
					</DetailFact>
				</DetailFacts>
			}
		>
			{tab === "overview" ? (
				<>
					{query.data.timeline && (
						<>
							<EpicProgress
								waves={query.data.timeline}
								openedAt={record.openedAt}
								target={record.targetResolutionAt}
							/>
							<EpicTimeline waves={query.data.timeline} />
						</>
					)}
					<EpicDelivery
						key={`${record.targetResolutionAt}|${record.proofRef}`}
						record={record}
						isPending={delivery.isPending}
						onSave={(value) => delivery.mutate(value)}
					/>
					<MutationError error={delivery.error} />
					<PageSection>
						<SectionHeader>
							<SectionHeading>
								<SectionTitle>Stage</SectionTitle>
								<SectionDescription>
									Work Items keep their own status when a work group closes.
								</SectionDescription>
							</SectionHeading>
						</SectionHeader>
						{record.stage === "closed" ? (
							<div className="flex flex-wrap items-center gap-3">
								<Text tone="secondary">
									{canMove
										? "This work group is closed."
										: "This work group is closed. Only an owner or admin can reopen it."}
								</Text>
								{canMove ? (
									<Button
										size="sm"
										variant="outline"
										disabled={reopen.isPending}
										onClick={() => reopen.mutate()}
									>
										{reopen.isPending ? "Reopening…" : "Reopen"}
									</Button>
								) : null}
							</div>
						) : (
							<div className="flex flex-wrap gap-2">
								{CASE_STAGES.map((stage) => (
									<Button
										key={stage}
										size="sm"
										variant={
											stage === record.stage
												? "secondary"
												: stage === "closed"
													? "destructive"
													: "outline"
										}
										disabled={update.isPending || stage === record.stage}
										onClick={() => update.mutate(stage)}
									>
										{update.isPending && update.variables === stage
											? `Moving to ${WORK_STREAM_STAGE_LABELS[stage]}…`
											: WORK_STREAM_STAGE_LABELS[stage]}
									</Button>
								))}
							</div>
						)}
					</PageSection>
					<MutationError error={update.error} />
					<MutationError error={reopen.error} />
				</>
			) : tab === "items" ? (
				<PageSection aria-label="Work Items in this work group">
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Work Items ({itemRows.length})</SectionTitle>
						</SectionHeading>
						<SectionActions>
							<Button
								ref={attachTrigger}
								aria-haspopup="dialog"
								onClick={() => {
									setTaskSearch("");
									setTaskId("");
									setTaskLabel("");
									setRationale("");
									attach.reset();
									setAttachOpen(true);
								}}
							>
								Add a Work Item
							</Button>
						</SectionActions>
					</SectionHeader>
					<DataTable
						data={itemRows}
						columns={itemColumns}
						rowKey="id"
						emptyTitle="No Work Items yet"
						emptyMessage="Use Add a Work Item above to link the first one."
						scrollLabel="Work Items in this work group"
						tableClassName="table-fixed min-w-[36rem]"
						rowActions={itemActions}
						rowActionsLabel={(row) => `Actions for ${row.title}`}
						collectionLabel="Work Items in this work group"
						collectionItem={(row) => (
							<li className="flex min-w-0 items-start" data-case-task>
								<Link
									variant="collection"
									href={`/work/items/${row.workItemId}`}
									className="min-w-0 flex-1 flex-col items-start! gap-1 py-3 ps-4 pe-2"
								>
									<span className="font-medium wrap-anywhere">{row.title}</span>
									{row.state ? (
										<span className="flex flex-wrap items-center gap-2">
											<Badge
												variant={WORK_ITEM_STATE_VARIANTS[row.state]}
												data-work-item-state={row.state}
											>
												{WORK_ITEM_STATE_LABELS[row.state]}
											</Badge>
										</span>
									) : null}
									{row.rationale ? (
										<Text
											as="span"
											role="label"
											tone="secondary"
											className="wrap-anywhere"
										>
											{row.rationale}
										</Text>
									) : null}
								</Link>
								<span className="shrink-0 pe-2 pt-3">
									<RowActionsMenu label={`Actions for ${row.title}`}>
										{itemActions(row)}
									</RowActionsMenu>
								</span>
							</li>
						)}
					/>
					<PageControls
						hasPrevious={itemPaging.hasPrevious}
						hasNext={Boolean(query.data.items.nextCursor)}
						onPrevious={itemPaging.reset}
						onBack={itemPaging.previous}
						onNext={() => {
							if (query.data.items.nextCursor)
								itemPaging.next(query.data.items.nextCursor);
						}}
					/>
				</PageSection>
			) : (
				<PageSection aria-label="Comments" data-epic-comments>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle>Comments</SectionTitle>
							<SectionDescription>
								Decisions and notes about this work group.
							</SectionDescription>
						</SectionHeading>
					</SectionHeader>
					<form
						className="grid gap-3"
						data-epic-comment-form
						onSubmit={(event) => {
							event.preventDefault();
							const body = comment.trim();
							if (body && !addComment.isPending) addComment.mutate(body);
						}}
					>
						<Textarea
							aria-label="Add a comment"
							placeholder="Share an update or note a decision"
							value={comment}
							maxLength={10_000}
							disabled={addComment.isPending}
							onChange={(event) => setComment(event.target.value)}
						/>
						<div>
							<Button
								type="submit"
								disabled={!comment.trim() || addComment.isPending}
							>
								{addComment.isPending ? "Posting…" : "Post comment"}
							</Button>
						</div>
						<MutationError error={addComment.error} />
					</form>
					{query.data.notes.length ? (
						<Collection
							aria-label="Comments"
							className="[&>li]:px-4 [&>li]:py-3"
						>
							{query.data.notes.map((note) => (
								<li
									className="min-w-0 space-y-1"
									key={note.id}
									data-epic-comment
								>
									<div className="flex min-w-0 flex-wrap items-center gap-x-2">
										<OperationActor
											type={note.authorType}
											id={note.authorId ?? "system"}
										/>
										<Text as="span" role="label" tone="secondary">
											<time
												dateTime={note.createdAt}
												title={absoluteTime(note.createdAt)}
											>
												{absoluteDate(note.createdAt)}
											</time>
										</Text>
									</div>
									<Text
										as="p"
										role="body"
										className="whitespace-pre-wrap break-words"
									>
										{note.body}
									</Text>
								</li>
							))}
						</Collection>
					) : (
						<Text tone="secondary">
							No comments yet. Write the first one above.
						</Text>
					)}
				</PageSection>
			)}
			<Dialog
				open={attachOpen}
				onOpenChange={(open) => {
					if (!attach.isPending) setAttachOpen(open);
				}}
			>
				<DialogContent size="sm" finalFocus={attachTrigger}>
					<DialogHeader>
						<DialogTitle>Add a Work Item</DialogTitle>
						<DialogDescription>
							Choose a Work Item from this project or search by title.
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-3"
						data-attach-task-form
						onSubmit={(event) => {
							event.preventDefault();
							if (taskId && !attach.isPending) attach.mutate();
						}}
					>
						<OperationPicker
							label="Choose a Work Item"
							options={taskOptions}
							value={taskId}
							selectedLabel={taskLabel}
							onSearch={setTaskSearch}
							onSelect={(id) => {
								setTaskId(id);
								setTaskLabel(
									taskOptions.find((option) => option.value === id)?.label ??
										"",
								);
							}}
						/>
						<Input
							aria-label="Why it belongs here (optional)"
							placeholder="Why it belongs here (optional)"
							value={rationale}
							onChange={(event) => setRationale(event.target.value)}
						/>
						<MutationError error={attach.error} />
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={attach.isPending}
								onClick={() => setAttachOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={!taskId || attach.isPending}>
								{attach.isPending ? "Adding…" : "Add Work Item"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
			<MoveEpicToProject
				open={moveOpen}
				onOpenChange={setMoveOpen}
				currentProjectId={record.projectId}
				projectOptions={projectOptions}
				isPending={move.isPending}
				error={move.error}
				onMove={(projectId, onDone) =>
					move.mutate(projectId, { onSuccess: onDone })
				}
			/>
			<ConfirmDialog
				open={removeOpen}
				onOpenChange={setRemoveOpen}
				title="Remove from work group"
				description={`Remove "${removeTarget?.title ?? "this Work Item"}" from this work group? The Work Item and its history stay.`}
				confirmLabel="Remove"
				pendingLabel="Removing…"
				destructive
				isPending={detach.isPending}
				error={detach.error}
				onConfirm={() => {
					if (removeTarget)
						detach.mutate(removeTarget.workItemId, {
							onSuccess: () => setRemoveOpen(false),
						});
				}}
			/>
		</DetailLayout>
	);
}
