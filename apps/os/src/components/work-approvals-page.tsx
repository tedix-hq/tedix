import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machines";
import { ChatCircle, Check, Pulse, X } from "@phosphor-icons/react";
import { errorMessage } from "@/lib/orpc-error";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { useEffect, useState } from "react";
import * as z from "zod";
import { ActivityAutoApproval } from "@/components/activity-auto-approval";
import { ActivityHistory } from "@/components/activity-history";
import { MachineApprovalReview } from "@/components/machine-approval-review";
import { ApprovalManifestReview } from "@/components/approval-manifest";
import { ApprovalProvenanceHistory } from "@/components/approval-provenance";
import {
	type ApprovalListItem,
	type ApprovalFilter,
	collapseIdenticalItems,
	describeApprovalFilter,
	filterApprovalItems,
	isOpenDecision,
	useApprovalInbox,
} from "@/components/approval-inbox";
import { resolutionNote } from "@/components/chat-approval-card";
import { BrowserTakeoverLiveView } from "@/components/browser-takeover-live-view";
import { ProvisionalOutcomes } from "@/components/provisional-outcomes";
import { EntityAvatar } from "@/shared/entity-avatar";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { DateTimePicker } from "@/components/kumo/date-picker";
import { FormField } from "@/components/kumo/forms/form-field";
import { IconFrame } from "@/components/kumo/icon-frame";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { Surface } from "@/components/kumo/surface";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { WorkHandInSendBack } from "@/components/work-hand-in-send-back";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { osApi } from "@/lib/api";
import { useOsFormattingPreferences, sentenceCase } from "@/lib/format";
import {
	FormPicker,
	usePrincipalOptions,
	useWorkItemOptions,
} from "@/components/work-form-pickers";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	workApprovalsQueryOptions,
	workItemsAwaitingMyApprovalQueryOptions,
	workItemReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workSchedulerQueryOptions } from "@/lib/query-options/work-operations";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { usePushConversation } from "@/lib/use-push-conversation";
import {
	ApprovalRequestError,
	MutationError,
	PageControls,
	useCursorPaging,
} from "./work-operations-shared";

type ApprovalsTab = "needs-you" | "auto" | "history";

const SOON_MS = 3 * 3_600_000;

const approvalProposalSchema = z
	.object({
		workItemId: z.string().trim().min(1, "Choose a Work Item."),
		workItemVersion: z
			.string()
			.regex(/^\d+$/, "Enter a valid Work Item version.")
			.transform(Number)
			.refine((value) => value >= 1, "Version must be at least 1."),
		proposalJson: z.string().refine((value) => {
			try {
				JSON.parse(value);
				return true;
			} catch {
				return false;
			}
		}, "Enter valid proposal JSON."),
		authorityKey: z.string().trim(),
		customAuthorityKey: z.string().trim(),
		approverType: z.enum(["user", "tedi"]),
		approverId: z.string().trim().min(1, "Choose who should approve."),
		requestRationale: z
			.string()
			.trim()
			.min(1, "Explain why authority is needed."),
		expiresAt: z.date().nullable().refine(Boolean, "Choose an expiry."),
	})
	.refine((value) => Boolean(value.customAuthorityKey || value.authorityKey), {
		message: "Choose what the approval covers.",
		path: ["authorityKey"],
	});

/** "expires in 20h", or "expired 3h ago" once the window has passed. */
function expiryLabel(expiresAt: string, now = new Date()): string {
	return Date.parse(expiresAt) <= now.getTime()
		? `expired ${relativeTime(expiresAt, now)}`
		: `expires ${relativeTime(expiresAt, now)}`;
}

export function WorkApprovalsPage({
	focusProposalId,
	focusApprovalId,
	filter,
	onFilterChange,
}: {
	focusProposalId?: string;
	focusApprovalId?: string;
	/** The tedi and tool the list is narrowed to (carried in the URL). */
	filter?: ApprovalFilter;
	onFilterChange?: (filter: ApprovalFilter) => void;
} = {}) {
	const [localFilter, setLocalFilter] = useState<ApprovalFilter>({});
	const activeFilter = filter ?? localFilter;
	const changeFilter = onFilterChange ?? setLocalFilter;
	useOsFormattingPreferences();
	const visibilityKey = focusProposalId
		? `work-approval:${focusProposalId}`
		: focusApprovalId
			? `work-approval:${focusApprovalId}`
			: null;
	const visibilityRef = usePushConversation<HTMLDivElement>(visibilityKey);
	const inbox = useApprovalInbox({ focusApprovalId, showExpired: true });
	const { workStartPending, count: waiting } = inbox;
	const [tab, setTab] = useState<ApprovalsTab>("needs-you");
	return (
		<div ref={visibilityRef} className="grid min-w-0 gap-4">
			<Tabs
				className="gap-0"
				onValueChange={(value) => setTab(value as ApprovalsTab)}
				value={tab}
			>
				<TabsList aria-label="Approvals" variant="line">
					<TabsTrigger className="px-2!" value="needs-you">
						Waiting
						{waiting > 0 ? (
							<Badge className="ml-1.5 tabular-nums" variant="secondary">
								{waiting}
							</Badge>
						) : null}
					</TabsTrigger>
					<TabsTrigger className="px-2!" value="auto">
						Automatic rules
					</TabsTrigger>
					<TabsTrigger className="px-2!" value="history">
						History
					</TabsTrigger>
				</TabsList>
				<TabsContent className="pt-4" value="needs-you">
					<NeedsYou
						inbox={inbox}
						workStartPending={workStartPending}
						focusProposalId={focusProposalId}
						focusApprovalId={focusApprovalId}
						filter={activeFilter}
						onFilterChange={changeFilter}
					/>
				</TabsContent>
				<TabsContent className="pt-2 pb-28 md:pb-16" value="auto">
					<Text as="p" className="m-0 pb-1" role="body" tone="secondary">
						Choose what can run without asking each time. Existing permissions
						and safeguards still apply.
					</Text>
					<ActivityAutoApproval canChange={inbox.canDecide} />
				</TabsContent>
				<TabsContent className="pt-2 pb-28 md:pb-16" value="history">
					<ActivityHistory
						canRetry={inbox.canDecide}
						tediNames={inbox.tediNames}
					/>
					<div className="px-4 py-3">
						<ApprovalProvenanceHistory />
					</div>
					<WorkStartHistory />
				</TabsContent>
			</Tabs>
		</div>
	);
}

type Inbox = ReturnType<typeof useApprovalInbox>;
type WorkStartRow = Awaited<
	ReturnType<typeof osApi.workApprovals.listInbox>
>["data"][number];

function NeedsYou({
	inbox,
	workStartPending,
	focusProposalId,
	focusApprovalId,
	filter,
	onFilterChange,
}: {
	inbox: Inbox;
	workStartPending: readonly WorkStartRow[];
	focusProposalId?: string;
	focusApprovalId?: string;
	filter: ApprovalFilter;
	onFilterChange: (filter: ApprovalFilter) => void;
}) {
	const filtered = filterApprovalItems(inbox.items, filter);
	const filterLabel = describeApprovalFilter(inbox.items, filter);
	const rows = collapseIdenticalItems(filtered);
	const recommended = filtered.filter(
		(item) => item.recommendation === "approved" && isOpenDecision(item),
	);
	const [confirmBulk, setConfirmBulk] = useState(false);
	const handedIn = useQuery(workItemsAwaitingMyApprovalQueryOptions());
	const handedInRows = handedIn.data?.data ?? [];
	const total = inbox.count;
	const hasFocusedProposal = Boolean(
		focusProposalId &&
		workStartPending.some((row) => row.proposal.id === focusProposalId),
	);
	const hasFocusedApproval = Boolean(
		focusApprovalId &&
		inbox.items.some(
			(item) =>
				item.target.plane === "runtime" &&
				item.target.approvalId === focusApprovalId,
		),
	);
	const staleFocusedNotification =
		!inbox.loading &&
		!inbox.readError &&
		((Boolean(focusProposalId) && !hasFocusedProposal) ||
			(Boolean(focusApprovalId) &&
				!hasFocusedApproval &&
				!inbox.focusedExpired));
	useEffect(() => {
		if (!focusProposalId && !focusApprovalId) return;
		const element = document.querySelector('[data-focused-approval="true"]');
		if (element && "scrollIntoView" in element) {
			element.scrollIntoView({ block: "center" });
		}
	}, [
		focusProposalId,
		focusApprovalId,
		hasFocusedProposal,
		hasFocusedApproval,
		inbox.focusedExpired?.key,
	]);
	// The card leaves the list once decided, so the result is a toast that
	// shows wherever the person has scrolled to.
	async function decide(
		row: readonly ApprovalListItem[],
		choice: "approved" | "rejected",
	) {
		const result = await inbox.decide(row, choice);
		if (!result) {
			toast.error("The decision could not be saved", {
				description: "The request is still waiting. Try again.",
			});
			return;
		}
		if (result.status === "approved") toast.success(result.message);
		else toast.message(result.message);
	}
	return (
		<div className="grid gap-4 pb-28 md:pb-16">
			<ActivityHistory
				attentionOnly
				only="approvals"
				canRetry={inbox.canDecide}
				tediNames={inbox.tediNames}
			/>
			{inbox.focusedExpired ? (
				<Surface
					className="p-3"
					data-focused-approval="true"
					role="status"
					tier="panel"
				>
					<Text as="p" className="m-0" role="body">
						{sanitizeUntrustedText(inbox.focusedExpired.title)}. This request
						expired.
					</Text>
				</Surface>
			) : null}
			{staleFocusedNotification ? (
				<Surface
					className="p-3"
					data-stale-notification="true"
					role="status"
					tier="panel"
				>
					<Text as="p" className="m-0" role="body" tone="secondary">
						This approval notification is no longer active. It may have already
						been decided, expired, or you may no longer have access.
					</Text>
				</Surface>
			) : null}
			{inbox.error ? (
				<Text as="p" className="m-0" role="body" tone="error">
					The decision could not be saved:{" "}
					{errorMessage(inbox.error, "something went wrong")}. The request is
					still waiting.
				</Text>
			) : null}
			{inbox.loading ? (
				<WorkListSkeleton />
			) : inbox.readError ? (
				<WorkReadFailure
					title="Approvals could not be loaded"
					error={inbox.readError}
					onRetry={inbox.retryReads}
					retrying={inbox.readRetrying}
				/>
			) : total === 0 && handedInRows.length === 0 ? (
				<WorkEmpty
					title="No requests awaiting approval"
					description="When an agent needs your approval, the request will appear here."
				/>
			) : (
				<>
					<div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
						<Text
							as="p"
							className="m-0 tabular-nums"
							role="label"
							tone="secondary"
						>
							{total} waiting · soonest to expire first
						</Text>
						{recommended.length > 1 ? (
							confirmBulk ? (
								<div className="flex flex-wrap items-center gap-2">
									<Button
										disabled={inbox.busy}
										icon={<Check size={14} />}
										onClick={async () => {
											setConfirmBulk(false);
											await decide(recommended, "approved");
										}}
										size="sm"
									>
										Approve these {recommended.length}
									</Button>
									<Button
										onClick={() => setConfirmBulk(false)}
										size="sm"
										variant="ghost"
									>
										Cancel
									</Button>
								</div>
							) : (
								<Button
									disabled={inbox.busy}
									onClick={() => setConfirmBulk(true)}
									size="sm"
									variant="secondary"
								>
									Approve {recommended.length} recommended
									{filterLabel ? ` for ${filterLabel}` : ""}
								</Button>
							)
						) : null}
					</div>
					{inbox.items.length > 0 ? (
						<ApprovalFilters
							items={inbox.items}
							filter={filter}
							onChange={onFilterChange}
						/>
					) : null}
					{inbox.items.length > 0 && filtered.length === 0 ? (
						<Text as="p" className="m-0" role="body" tone="secondary">
							No waiting requests match {filterLabel ?? "this filter"}. Clear
							the filter to see all {inbox.items.length}.
						</Text>
					) : null}
					{confirmBulk ? (
						<Text as="p" className="m-0" role="label" tone="secondary">
							Recommended for approval
							{filterLabel ? ` (filtered to ${filterLabel})` : ""}. Check each
							request before approving:{" "}
							{recommended
								.map((item) => sanitizeUntrustedText(item.title))
								.join("; ")}
							.
						</Text>
					) : null}
					{rows.length > 0 ? (
						<Collection aria-label="Needs you">
							{rows.map((row) => (
								<ApprovalCard
									busy={row.some((item) => inbox.isPending(item.key))}
									focused={Boolean(
										focusApprovalId &&
										row.some(
											(item) =>
												item.target.plane === "runtime" &&
												item.target.approvalId === focusApprovalId,
										),
									)}
									key={row[0]!.key}
									onDecide={(choice) => void decide(row, choice)}
									onRefresh={() => void inbox.refresh()}
									row={row}
								/>
							))}
						</Collection>
					) : null}
					{inbox.hidden > 0 ? (
						<Text as="p" className="m-0" role="label" tone="secondary">
							{inbox.hidden} more are waiting. Decide some of these to see them.
						</Text>
					) : null}
					{workStartPending.length > 0 ? (
						<WorkStartCards
							rows={workStartPending}
							focusProposalId={focusProposalId}
						/>
					) : null}
				</>
			)}
			{handedInRows.length > 0 ? <HandedInCards rows={handedInRows} /> : null}
			{inbox.expired.length > 0 ? <ExpiredRequests inbox={inbox} /> : null}
			<ProvisionalOutcomes
				canChange={inbox.canDecide}
				tediNames={inbox.tediNames}
			/>
		</div>
	);
}

const ANY = "any";

function ApprovalFilters({
	items,
	filter,
	onChange,
}: {
	items: readonly ApprovalListItem[];
	filter: ApprovalFilter;
	onChange: (filter: ApprovalFilter) => void;
}) {
	const tedis: Record<string, string> = {
		[ANY]: "Any tedi",
	};
	const tools: Record<string, string> = { [ANY]: "Any tool" };
	for (const item of items) {
		if (item.tedi) tedis[item.tedi.id] = item.tedi.name;
		if (item.actionType) tools[item.actionType] = item.actionType;
	}
	// A filter from the URL stays visible even when nothing matches it now.
	if (filter.tedi && !tedis[filter.tedi]) tedis[filter.tedi] = filter.tedi;
	if (filter.tool && !tools[filter.tool]) tools[filter.tool] = filter.tool;
	const pick =
		(key: keyof ApprovalFilter) => (next: string | null | undefined) =>
			onChange({
				...filter,
				[key]: !next || next === ANY ? undefined : next,
			});
	return (
		<div className="grid gap-2 sm:grid-cols-2">
			{(
				[
					["tedi", "Tedi", tedis],
					["tool", "Tool", tools],
				] as const
			).map(([key, label, options]) => (
				<div className="grid min-w-0 gap-1" key={key}>
					<Text as="span" role="label" tone="secondary">
						{label}
					</Text>
					<Select
						value={filter[key] ?? ANY}
						items={options}
						onValueChange={pick(key)}
					>
						<SelectTrigger aria-label={label} className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{Object.entries(options).map(([value, text]) => (
								<SelectItem key={value} value={value}>
									{text}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			))}
		</div>
	);
}

type HandedInRow = Awaited<
	ReturnType<typeof osApi.workItems.list>
>["data"][number];

/** Work an agent handed in that waits for this person's approval. */
function HandedInCards({ rows }: { rows: readonly HandedInRow[] }) {
	const client = useQueryClient();
	const approve = useMutation({
		mutationFn: ({ id, version }: HandedInRow) =>
			osApi.workItems.complete({ id, expectedHandInVersion: version }),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			}),
	});
	return (
		<PageSection aria-labelledby="handed-in-title">
			<SectionTitle id="handed-in-title">
				Work handed in for your approval
			</SectionTitle>
			<Collection aria-labelledby="handed-in-title">
				{rows.map((item) => (
					<li className="grid gap-3 p-4" data-approval-card="" key={item.id}>
						<SectionActions>
							<Badge variant="secondary">Handed in · Awaiting approval</Badge>
							{item.reviewDueAt ? (
								<Badge
									title={`Due ${absoluteTime(item.reviewDueAt)}`}
									variant="outline"
								>
									<time dateTime={item.reviewDueAt}>
										due {relativeTime(item.reviewDueAt)}
									</time>
								</Badge>
							) : null}
						</SectionActions>
						<Text as="h3" className="m-0 break-words" role="body" tone="strong">
							<Link variant="record" href={`/work/items/${item.id}`}>
								{item.title}
							</Link>
						</Text>
						<Text as="p" className="m-0" role="body">
							<span className="text-kumo-subtle">If you approve: </span>
							the Work is completed and dependent items are released.
						</Text>
						<SectionActions>
							<Button
								disabled={approve.isPending}
								icon={<Check size={14} />}
								onClick={() => approve.mutate(item)}
							>
								Approve
							</Button>
							<WorkHandInSendBack
								key={item.version}
								itemId={item.id}
								version={item.version}
								disabled={approve.isPending}
							/>
							<Button
								render={<Link href={`/work/items/${item.id}`} />}
								variant="secondary"
							>
								Open
							</Button>
						</SectionActions>
					</li>
				))}
			</Collection>
			<MutationError error={approve.error} />
		</PageSection>
	);
}

function ApprovalCard({
	row,
	busy,
	focused = false,
	onDecide,
	onRefresh,
}: {
	row: readonly ApprovalListItem[];
	busy: boolean;
	focused?: boolean;
	onDecide: (choice: "approved" | "rejected") => void;
	onRefresh: () => void;
}) {
	const item = row[0]!;
	const repeats = row.length;
	const [linkedOpen, setLinkedOpen] = useState(false);
	const machineWriteId =
		item.actionType === HOME_MACHINE_WRITE_ACTION &&
		item.target.plane === "runtime"
			? item.target.approvalId
			: null;
	const title = sanitizeUntrustedText(item.title);
	const expiresAt = item.expiresAt;
	const soon =
		expiresAt !== null && Date.parse(expiresAt) - Date.now() < SOON_MS;
	const who = item.tedi ? sanitizeUntrustedText(item.tedi.name) : "an agent";
	return (
		<li
			aria-label={title}
			className="grid gap-3 p-4 data-focused-approval:ring-2 data-focused-approval:ring-inset data-focused-approval:ring-kumo-brand"
			data-approval-card=""
			data-focused-approval={focused ? "true" : undefined}
		>
			<SectionActions>
				<Badge variant="secondary">
					{item.resolution?.kind === "recording"
						? "Recording decision"
						: item.resolution?.kind === "finish"
							? "Decision incomplete"
							: "Waiting for approval"}
				</Badge>
				{item.chip.tone === "error" ? (
					<Badge variant="error">{item.chip.label}</Badge>
				) : null}
				{expiresAt ? (
					<Badge
						title={`Expires ${absoluteTime(expiresAt)}`}
						variant={soon ? "warning" : "outline"}
					>
						<time dateTime={expiresAt}>{expiryLabel(expiresAt)}</time>
					</Badge>
				) : null}
				{repeats > 1 ? (
					<Badge variant="outline">{repeats} identical</Badge>
				) : null}
			</SectionActions>
			<div className="flex min-w-0 items-start gap-3">
				{item.tedi ? (
					<EntityAvatar
						className="mt-0.5 size-8 shrink-0"
						id={item.tedi.id}
						kind="tedi"
						name={item.tedi.name}
					/>
				) : (
					<IconFrame aria-hidden appearance="fill" size="sm" className="mt-0.5">
						<Pulse size={16} />
					</IconFrame>
				)}
				<div className="grid min-w-0 flex-1 gap-1">
					<Text as="h3" className="m-0 break-words" role="body" tone="strong">
						{title}
					</Text>
					{item.details.length > 0 ? (
						<Text as="p" className="m-0 break-words" role="label">
							{sanitizeUntrustedText(item.details.join(" · "))}
						</Text>
					) : null}
					<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle type-tedix-label">
						<span className="min-w-0 break-words">
							Asked by {who}
							{item.where ? ` in ${sanitizeUntrustedText(item.where)}` : ""}
						</span>
						{item.requestedAt ? (
							<time
								dateTime={item.requestedAt}
								title={absoluteTime(item.requestedAt)}
							>
								{relativeTime(item.requestedAt)}
							</time>
						) : null}
					</div>
				</div>
			</div>
			<MachineApprovalReview
				payload={
					item.raw && typeof item.raw === "object" && !Array.isArray(item.raw)
						? (item.raw as Record<string, unknown>).payload
						: null
				}
			/>
			<Text as="p" className="m-0" role="body">
				<span className="text-kumo-subtle">If you approve: </span>
				{item.ifApproved}
			</Text>
			<Text as="p" className="m-0" role="label" tone="secondary">
				Tedix suggests:{" "}
				<strong className="font-medium text-kumo-default">
					{item.recommendation === "approved" ? "approve" : "reject"}
				</strong>
				. {item.recommendationReason}
			</Text>
			{item.actionType === "browser.live_view_takeover" &&
			item.target.plane === "runtime" ? (
				<BrowserTakeoverLiveView approvalId={item.target.approvalId} />
			) : null}
			{item.resolution ? (
				<Text
					as="p"
					className="m-0"
					data-approval-resolution={item.resolution.kind}
					role="label"
					tone="secondary"
				>
					{resolutionNote(item.resolution)}
				</Text>
			) : null}
			<SectionActions>
				{machineWriteId ? (
					<Button onClick={() => setLinkedOpen(true)}>
						Review machine write
					</Button>
				) : (
					<ApprovalCardActions
						busy={busy}
						item={item}
						onDecide={onDecide}
						onRefresh={onRefresh}
						repeats={repeats}
					/>
				)}
				{item.conversationId ? (
					<Link
						className="inline-flex min-h-9 items-center gap-1.5 px-2 type-tedix-control"
						href={`/chat?conversation=${encodeURIComponent(item.conversationId)}`}
					>
						<ChatCircle aria-hidden size={14} />
						Ask the tedi
					</Link>
				) : null}
			</SectionActions>
			{machineWriteId && (linkedOpen || focused) ? (
				<ApprovalManifestReview
					approvalRequestIds={[machineWriteId]}
					onClose={() => {
						setLinkedOpen(false);
						onRefresh();
					}}
				/>
			) : null}
			<Collapsible>
				<CollapsibleDefaultTrigger className="group/disclosure w-fit text-kumo-subtle">
					Details
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<dl className="m-0 mt-2 grid gap-2 type-tedix-label">
						{[
							["What it does", item.what],
							["If you reject", item.ifRejected],
							["Why it is waiting", item.technical ?? item.chip.label],
						].map(([label, text]) => (
							<div className="grid gap-0.5" key={label}>
								<dt className="text-kumo-subtle">{label}</dt>
								<dd className="m-0 break-words text-kumo-default">
									{sanitizeUntrustedText(text ?? "")}
								</dd>
							</div>
						))}
					</dl>
					{item.raw ? (
						<CodeBlock
							className="mt-2 max-h-64 overflow-auto"
							code={JSON.stringify(item.raw, null, 2)}
							lang="json"
							showCopyButton
						/>
					) : null}
					{item.target.plane === "runtime" && !machineWriteId ? (
						<div className="mt-2 grid gap-2">
							{linkedOpen ? (
								<ApprovalManifestReview
									approvalRequestIds={[item.target.approvalId]}
									onClose={() => setLinkedOpen(false)}
								/>
							) : (
								<Button
									className="w-fit"
									onClick={() => setLinkedOpen(true)}
									size="sm"
									variant="ghost"
								>
									Check linked requests
								</Button>
							)}
						</div>
					) : null}
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}

/**
 * Only actions the server accepts: Retry (a re-read) while a decision is being
 * recorded, the one recorded decision when it did not finish, otherwise both.
 */
function ApprovalCardActions({
	item,
	repeats,
	busy,
	onDecide,
	onRefresh,
}: {
	item: ApprovalListItem;
	repeats: number;
	busy: boolean;
	onDecide: (choice: "approved" | "rejected") => void;
	onRefresh: () => void;
}) {
	const resolution = item.resolution;
	if (resolution?.kind === "recording")
		return (
			<Button disabled={busy} onClick={onRefresh} variant="secondary">
				Retry
			</Button>
		);
	if (resolution?.kind === "finish") {
		const approve = resolution.decision === "approve";
		return (
			<Button
				disabled={busy}
				icon={approve ? <Check size={14} /> : <X size={14} />}
				loading={busy}
				onClick={() => onDecide(approve ? "approved" : "rejected")}
			>
				{approve ? "Finish approval" : "Finish rejection"}
			</Button>
		);
	}
	return (
		<>
			<Button
				disabled={busy}
				icon={<Check size={14} />}
				loading={busy}
				onClick={() => onDecide("approved")}
			>
				{repeats > 1 ? `Approve all ${repeats}` : "Approve"}
			</Button>
			<Button
				disabled={busy}
				icon={<X size={14} />}
				onClick={() => onDecide("rejected")}
				variant="secondary"
			>
				{repeats > 1 ? `Reject all ${repeats}` : "Reject"}
			</Button>
		</>
	);
}

function ExpiredRequests({ inbox }: { inbox: Inbox }) {
	return (
		<PageSection aria-labelledby="expired-approvals-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="expired-approvals-title">
						Expired · {inbox.expired.length}
					</SectionTitle>
					<SectionDescription>
						No one answered in time, so these did not run.
					</SectionDescription>
				</SectionHeading>
				<SectionActions>
					<Button
						disabled={inbox.clearExpired.isPending}
						onClick={() => inbox.clearExpired.mutate()}
						size="sm"
						variant="secondary"
					>
						Clear expired
					</Button>
				</SectionActions>
			</SectionHeader>
			<Collection aria-labelledby="expired-approvals-title">
				{inbox.expired.map((item) => (
					<li className="grid gap-1 px-4 py-2" key={item.key}>
						<Badge className="w-fit" variant="outline">
							{item.expiresAt ? (
								<time dateTime={item.expiresAt}>
									{expiryLabel(item.expiresAt)}
								</time>
							) : (
								"Expired"
							)}
						</Badge>
						<Text as="span" className="wrap-anywhere" role="label">
							{sanitizeUntrustedText(item.title)}
						</Text>
					</li>
				))}
			</Collection>
			<MutationError error={inbox.clearExpired.error} />
		</PageSection>
	);
}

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

function WorkStartCards({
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
										"a Work item"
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
								the Work item may start with the scope it asked for.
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
							? "Approved. The Work item can start."
							: "Rejected. The Work item stays waiting."}
					</Text>
				</div>
			) : null}
			<MutationError error={decide.error} />
		</PageSection>
	);
}

function WorkStartHistory() {
	const client = useQueryClient();
	const paging = useCursorPaging<{ at: string; id: string }>();
	const query = useQuery(workApprovalsQueryOptions(paging.cursor));
	const [mobileProposalOpen, setMobileProposalOpen] = useState(false);
	const propose = useMutation({
		mutationFn: (value: z.output<typeof approvalProposalSchema>) =>
			osApi.workApprovals.propose({
				workItemId: value.workItemId,
				workItemVersion: value.workItemVersion,
				proposal: JSON.parse(value.proposalJson) as never,
				authorityKey: value.customAuthorityKey || value.authorityKey,
				approverType: value.approverType,
				approverId: value.approverId,
				requestRationale: value.requestRationale,
				expiresAt: value.expiresAt?.toISOString() ?? "",
			}),
		onSuccess: async (_result, value) => {
			form.setFieldValue("proposalJson", "{}");
			form.setFieldValue("requestRationale", "");
			paging.reset();
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.workApprovals() }),
				client.invalidateQueries({
					queryKey: workItemReadinessQueryOptions(value.workItemId).queryKey,
				}),
				client.invalidateQueries({
					queryKey: workSchedulerQueryOptions().queryKey,
				}),
			]);
		},
	});
	const form = useZodForm({
		schema: approvalProposalSchema,
		defaultValues: {
			workItemId: "",
			workItemVersion: "1",
			proposalJson: "{}",
			authorityKey: "",
			customAuthorityKey: "",
			approverType: "user",
			approverId: "",
			requestRationale: "",
			expiresAt: null,
		},
		validateOn: "submit",
		onSubmit: ({ value }) => propose.mutate(value),
	});
	const workItemPicker = useWorkItemOptions();
	const approverType = useStore(
		form.store,
		(state) => state.values.approverType,
	);
	const approverOptions = usePrincipalOptions(approverType);
	const chosenItemId = useStore(form.store, (state) => state.values.workItemId);
	const chosenVersion = workItemPicker.versions.get(chosenItemId);
	useEffect(() => {
		if (chosenVersion)
			form.setFieldValue("workItemVersion", String(chosenVersion));
	}, [chosenVersion, form]);
	useEffect(() => {
		form.setFieldValue("approverId", "");
	}, [approverType, form]);
	// Offer the approval kinds this organization has already used.
	const authorityOptions = [
		...new Set(
			(query.data?.data ?? []).map((row) => row.proposal.authorityKey),
		),
	].map((value) => ({
		value,
		label: sentenceCase(value.replaceAll(/[._:-]/g, " ")),
	}));
	const rows = (query.data?.data ?? []).filter(
		({ effectiveStatus, canDecide }) =>
			effectiveStatus !== "pending" || !canDecide,
	);
	return (
		<PageSection
			aria-labelledby="work-start-history-title"
			className="pb-24 md:pb-8"
		>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="work-start-history-title">
						Work start approvals
					</SectionTitle>
					<SectionDescription>
						Decisions that let a Work item start, and requests waiting on
						someone else.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{query.isPending ? (
				<WorkListSkeleton />
			) : query.isError ? (
				<WorkReadFailure
					title="Work start approvals unavailable"
					error={query.error}
					onRetry={() => query.refetch({ cancelRefetch: false })}
					retrying={query.isFetching}
				/>
			) : rows.length === 0 ? (
				<WorkEmpty
					title="No Work start approvals"
					description="Approvals a Work item needed before it could start appear here."
				/>
			) : (
				<Collection aria-labelledby="work-start-history-title">
					{rows.map(({ proposal, effectiveStatus, workItem }) => (
						<li className="grid gap-2 px-4 py-2.5" key={proposal.id}>
							<Badge
								className="w-fit"
								variant={
									effectiveStatus === "approved"
										? "success"
										: effectiveStatus === "rejected"
											? "error"
											: effectiveStatus === "pending"
												? "outline"
												: "warning"
								}
							>
								{effectiveStatus === "pending"
									? "Waiting on someone else"
									: effectiveStatus.charAt(0).toUpperCase() +
										effectiveStatus.slice(1)}
							</Badge>
							<div className="grid min-w-0 gap-0.5">
								<Text
									as="span"
									className="break-words"
									role="body"
									tone="strong"
								>
									{sanitizeUntrustedText(
										sentenceCase(proposal.action.replaceAll(/[._:-]/g, " ")),
									)}
								</Text>
								<Text
									as="span"
									className="truncate"
									role="label"
									tone="secondary"
								>
									{workItem ? (
										<Link variant="record" href={`/work/items/${workItem.id}`}>
											{workItem.title}
										</Link>
									) : (
										"Work item"
									)}
								</Text>
								<Text
									as="span"
									className="line-clamp-2"
									role="label"
									tone="secondary"
								>
									{sanitizeUntrustedText(proposal.requestRationale)}
								</Text>
							</div>
						</li>
					))}
				</Collection>
			)}
			<PageControls
				hasPrevious={paging.hasPrevious}
				hasNext={Boolean(query.data?.hasMore && query.data.nextCursor)}
				onPrevious={paging.reset}
				onBack={paging.previous}
				onNext={() => {
					if (query.data?.nextCursor) paging.next(query.data.nextCursor);
				}}
			/>
			<ResponsiveFormSurface
				collapse="always"
				title="Ask someone to approve a Work item"
				description="Send a new approval request to another person or tedi."
				mobileDescription="Send a new approval request to another person or tedi."
				mobileOpen={mobileProposalOpen}
				onMobileOpenChange={setMobileProposalOpen}
			>
				<form
					className="grid gap-3 md:grid-cols-2"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						void form.handleSubmit();
					}}
				>
					<FormField form={form} name="workItemId" label="Work Item">
						{(field) => (
							<FormPicker
								field={field}
								label="Choose a Work Item"
								options={workItemPicker.options}
								status={workItemPicker.status}
								onRetry={workItemPicker.retry}
								onSearch={workItemPicker.onSearch}
							/>
						)}
					</FormField>
					<FormField
						form={form}
						name="authorityKey"
						label="What the approval covers"
					>
						{(field) => (
							<FormPicker
								field={field}
								label="Choose what it covers"
								options={authorityOptions}
							/>
						)}
					</FormField>
					<FormField form={form} name="approverId" label="Who should approve">
						{(field) => (
							<FormPicker
								key={approverType}
								field={field}
								label={
									approverType === "user" ? "Choose a person" : "Choose a tedi"
								}
								options={approverOptions}
							/>
						)}
					</FormField>
					<FormField form={form} name="approverType" label="Approver is a">
						{(field, meta) => (
							<FormSelect field={field} {...meta}>
								<SelectItem value="user">Person</SelectItem>
								<SelectItem value="tedi">Tedi</SelectItem>
							</FormSelect>
						)}
					</FormField>
					<FormField form={form} name="expiresAt" label="Expiry">
						{(field, meta) => (
							<DateTimePicker
								id={meta.id}
								aria-label="Approval expiry"
								aria-describedby={meta.errorId ?? meta.descriptionId}
								aria-invalid={meta.invalid}
								min={new Date()}
								onChange={field.handleChange}
								value={field.state.value}
							/>
						)}
					</FormField>
					<FormField
						form={form}
						name="requestRationale"
						label="Why it is needed"
					>
						{(field, meta) => <FormTextarea field={field} {...meta} />}
					</FormField>
					<Collapsible className="md:col-span-2">
						<CollapsibleDefaultTrigger>
							Advanced: custom approval type and details
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="grid gap-3 pt-3 md:grid-cols-2">
								<FormField
									form={form}
									name="customAuthorityKey"
									label="Other approval type (technical name)"
								>
									{(field, meta) => <FormInput field={field} {...meta} />}
								</FormField>
								<FormField
									form={form}
									name="workItemVersion"
									label="Work Item version"
								>
									{(field, meta) => <FormInput field={field} {...meta} />}
								</FormField>
								<FormField
									form={form}
									name="proposalJson"
									label="Extra details (JSON)"
								>
									{(field, meta) => (
										<FormTextarea
											field={field}
											{...meta}
											className="min-h-32 font-mono"
										/>
									)}
								</FormField>
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
					<Button
						className="md:col-span-2"
						disabled={propose.isPending}
						type="submit"
					>
						Send request
					</Button>
					<ApprovalRequestError error={propose.error} />
				</form>
			</ResponsiveFormSurface>
		</PageSection>
	);
}
