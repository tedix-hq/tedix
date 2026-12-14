import { SETTINGS_AUDIT_ACTIONS } from "@tedix/api-contract/schemas/audit-actions";
import { OS_WORKSPACE_INSPECTION_ACTION } from "@tedix/api-contract/schemas/os-workspace-inspections";
import {
	ArrowClockwise,
	CaretDown,
	ClockCounterClockwise,
	DownloadSimple,
} from "@phosphor-icons/react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { getOsSurface } from "@/lib/os-navigation";
import { useId, useMemo, useState, useContext } from "react";
import * as z from "zod";
import { AUDIT_EXPORT_TRUNCATED_FILENAME } from "@tedix/api-contract/schemas/audit";
import { FormInput } from "@/components/forms/form-input";
import { Text } from "@/components/kumo/text";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Collection, PageToolbar } from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { KumoTabs } from "@/components/kumo/tabs";
import { ListEmpty, ListState } from "@/components/list-state";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { Surface } from "@/components/kumo/surface";
import { osApi } from "@/lib/api";
import {
	AUDIT_ALL_RESOURCES,
	AUDIT_DEFAULT_FILTERS,
	AUDIT_PAGE_SIZE,
	type AuditFilterValues,
	type AuditSearch,
	auditExportFilters,
	auditSearchInput,
	hasAuditFilters,
	isDefaultAuditSearch,
} from "@/lib/audit-search";
import {
	useOsFormattingPreferences,
	formatCount,
	humanize,
	sentenceCase,
} from "@/lib/format";
import { auditSearchQueryOptions } from "@/lib/query-options/admin";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	WorkActorAvatar,
	WorkActorDirectoryContext,
} from "@/components/work-actor-avatar";
import type { ActorDirectory } from "@/lib/work-actor";
import { useTediNames } from "@/lib/use-tedi-names";

// ---------------------------------------------------------------------------
// Types (contract-derived — the audit contract exports no schema types)
// ---------------------------------------------------------------------------

/** One immutable org audit event, as `GET /audit` returns it. */
export type AuditEvent = Awaited<
	ReturnType<typeof osApi.audit.search>
>["data"][number];

export type AuditActorType = AuditEvent["actorType"];

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Chip tones follow the shared OS governance-tone vocabulary. */
export type ActorTone = "neutral" | "active" | "done" | "warn";

/**
 * Human actors read as active, tedis as first-class workers, external harness
 * agents as noteworthy; kernel/service/machine callers stay neutral — being a
 * machine actor on the audit trail is normal, not a warning.
 */
function actorTone(actorType: AuditActorType): ActorTone {
	switch (actorType) {
		case "user":
			return "active";
		case "tedi":
			return "done";
		case "external_agent":
			return "warn";
		default:
			return "neutral";
	}
}

export const ACTOR_TONE_BADGE_VARIANTS: Record<ActorTone, BadgeVariant> = {
	neutral: "secondary",
	active: "info",
	done: "success",
	warn: "warning",
};

/** Display names keep internal actor types out of the activity list. */
const ACTOR_TYPE_LABELS: Partial<Record<AuditActorType, string>> = {
	user: "Person",
	external_agent: "Coding assistant",
	kernel: "Tedix",
	api_key: "API key",
	m2m: "M2M",
};

function auditActionLabel(action: string): string {
	if (action === "home.tool_write" || action === "home_tool_write")
		return "Chat action";
	if (action === OS_WORKSPACE_INSPECTION_ACTION)
		return "An organization admin inspected a workspace";
	if (action.split(".").at(-1)?.toLowerCase() === "createmany")
		return "Created multiple records";
	return sentenceCase(action.replaceAll(".", " "));
}

function actorTypeLabel(actorType: AuditActorType): string {
	return ACTOR_TYPE_LABELS[actorType] ?? sentenceCase(actorType);
}

/** Names use the shared actor directory; IDs remain diagnostic fields. */
export function actorLabel(
	event: AuditEvent,
	tediNames: Record<string, string> = {},
	directory: ActorDirectory = new Map(),
): string | null {
	if (event.actorType === "anonymous") return null;
	const known = directory.get(`${event.actorType}:${event.actorId}`)?.name;
	if (known) return known;
	if (event.actorType === "tedi")
		return tediNames[event.actorId] ?? "Name unavailable";
	if (event.actorType === "user" || event.actorType === "external_agent")
		return "Name unavailable";
	return event.actorId;
}

function AuditIdentity({
	event,
	tediNames,
}: {
	event: AuditEvent;
	tediNames: Record<string, string>;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const name = actorLabel(event, tediNames, directory);
	return (
		<span className="inline-flex min-w-0 items-center gap-2">
			{name && (
				<WorkActorAvatar
					actor={{ type: event.actorType, id: event.actorId }}
					name={name}
					detail={`${actorTypeLabel(event.actorType)}: ${event.actorId}`}
					className="max-sm:min-h-11 max-sm:min-w-11 coarse:min-h-11 coarse:min-w-11"
				/>
			)}
			<span className="min-w-0">
				<AuditActorChip actorType={event.actorType} />
				{name && (
					<Text as="span" role="label" className="block truncate">
						{name}
					</Text>
				)}
				{name && (
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="block truncate"
						title={event.actorId}
					>
						{event.actorId.slice(0, 8)}
					</Text>
				)}
			</span>
		</span>
	);
}

/** How many resource-type facet tabs render beside "All". */
const FACET_LIMIT = 4;

/**
 * Resource-type facets derived from returned data — `resourceType` is an open
 * string in the contract, so the filter values must come from the events
 * themselves, never a hardcoded enum. Most frequent first, name-tiebroken.
 */
function resourceTypeFacets(
	events: readonly AuditEvent[],
	cap: number = FACET_LIMIT,
): string[] {
	const counts = new Map<string, number>();
	for (const event of events) {
		counts.set(event.resourceType, (counts.get(event.resourceType) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, cap)
		.map(([type]) => type);
}

// ---------------------------------------------------------------------------
// Pure presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

function AuditActorChip({ actorType }: { actorType: AuditActorType }) {
	const tone = actorTone(actorType);
	return (
		<Badge variant={ACTOR_TONE_BADGE_VARIANTS[tone]} data-tone={tone}>
			{actorTypeLabel(actorType)}
		</Badge>
	);
}

export function AuditEventRow({
	event,
	tediNames = {},
	onInspect,
}: {
	event: AuditEvent;
	tediNames?: Record<string, string>;
	onInspect?: (event: AuditEvent) => void;
}) {
	useOsFormattingPreferences();
	return (
		<li className="relative flex min-w-0 items-start gap-3 px-3 py-3 has-[button]:hover:bg-kumo-tint has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-kumo-focus">
			<span className="flex min-w-0 flex-1 flex-col gap-1">
				<AuditIdentity event={event} tediNames={tediNames} />
				{/* The exact action string stays on title — filters take exact values. */}
				<Text
					role="body"
					tone="strong"
					weight="medium"
					as="strong"
					truncate
					title={event.action}
				>
					{auditActionLabel(event.action)}
				</Text>
				<Text role="label" tone="secondary" as="span" truncate>
					{humanize(event.resourceType)}
					{event.resourceId ? ` · ${event.resourceId}` : ""}
					{" · "}
					<time
						dateTime={event.timestamp}
						title={absoluteTime(event.timestamp)}
					>
						{relativeTime(event.timestamp)}
					</time>
					{event.ipAddress ? ` · from ${event.ipAddress}` : ""}
				</Text>
			</span>
			{onInspect && (
				<Button
					variant="ghost"
					size="sm"
					className="min-h-11 shrink-0"
					onClick={() => onInspect(event)}
					aria-label={`View details for ${event.action} event`}
				>
					Details
				</Button>
			)}
		</li>
	);
}

/**
 * The desktop audit projection is a Kumo table, rather than a second list
 * recipe. It keeps the fields people scan across immutable event records in
 * stable columns, while the existing row recipe remains the narrow-screen
 * representation where that density would force horizontal scanning.
 */
function AuditEventTable({
	events,
	tediNames = {},
	onInspect,
}: {
	events: readonly AuditEvent[];
	tediNames?: Record<string, string>;
	onInspect?: (event: AuditEvent) => void;
}) {
	useOsFormattingPreferences();
	return (
		<div className="hidden lg:block">
			<Table aria-label="Audit events" scrollLabel="Audit events table">
				<TableHeader>
					<TableRow>
						<TableHead>Actor</TableHead>
						<TableHead>Action</TableHead>
						<TableHead>Resource</TableHead>
						<TableHead>Source</TableHead>
						<TableHead>When</TableHead>
						{onInspect && <TableHead>Details</TableHead>}
					</TableRow>
				</TableHeader>
				<TableBody>
					{events.map((event) => {
						return (
							<TableRow
								key={event.id}
								className="relative has-[button]:hover:bg-kumo-tint has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-kumo-focus"
							>
								<TableCell className="max-w-52">
									<AuditIdentity event={event} tediNames={tediNames} />
								</TableCell>
								<TableCell className="max-w-60">
									<Text
										role="body"
										weight="medium"
										as="span"
										truncate
										className="block"
										title={event.action}
									>
										{auditActionLabel(event.action)}
									</Text>
								</TableCell>
								<TableCell className="max-w-60">
									<Text
										role="label"
										tone="secondary"
										as="span"
										truncate
										className="block"
										title={event.resourceId ?? undefined}
									>
										{humanize(event.resourceType)}
										{event.resourceId ? ` · ${event.resourceId}` : ""}
									</Text>
								</TableCell>
								<TableCell className="max-w-40 text-kumo-subtle">
									<span
										className="block truncate"
										title={event.ipAddress ?? undefined}
									>
										{event.ipAddress ?? "—"}
									</span>
								</TableCell>
								<TableCell className="text-kumo-subtle">
									<time
										dateTime={event.timestamp}
										title={absoluteTime(event.timestamp)}
									>
										{relativeTime(event.timestamp)}
									</time>
								</TableCell>
								{onInspect && (
									<TableCell>
										<Button
											variant="ghost"
											size="sm"
											className="min-h-11"
											onClick={() => onInspect(event)}
											aria-label={`View details for ${event.action} event`}
										>
											Details
										</Button>
									</TableCell>
								)}
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
		</div>
	);
}

/** Audit metadata comes from an open JSON field. Render it as escaped text. */
function formatAuditMetadata(metadata: AuditEvent["metadata"]): string {
	if (metadata == null) return "No metadata recorded";
	try {
		return JSON.stringify(metadata, null, 2) ?? "No metadata recorded";
	} catch {
		return "Metadata could not be displayed";
	}
}

function AuditEventDetails({
	event,
	tediNames = {},
}: {
	event: AuditEvent;
	tediNames?: Record<string, string>;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const actor = actorLabel(event, tediNames, directory);
	// Identifiers truncate in a copyable field instead of wrapping across the
	// phone dialog; prose values stay as text.
	const fields: [label: string, value: string, copyable?: boolean][] = [
		["Actor", actor ?? actorTypeLabel(event.actorType)],
		["Actor type", actorTypeLabel(event.actorType)],
		["Actor ID", event.actorId, true],
		["Action", event.action],
		["Resource type", event.resourceType],
		["Resource ID", event.resourceId ?? "Not recorded", !!event.resourceId],
		["Source IP", event.ipAddress ?? "Not recorded"],
		["User agent", event.userAgent ?? "Not recorded"],
		["Event ID", event.id, true],
		["Organization ID", event.organizationId, true],
	];

	return (
		<div className="grid min-w-0 gap-4">
			<dl className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2">
				{fields.map(([label, value, copyable]) => (
					<div key={label} className="min-w-0">
						<dt className="text-kumo-subtle type-tedix-label">{label}</dt>
						<dd className="min-w-0 break-all text-kumo-default type-tedix-body">
							{copyable ? (
								<ClipboardText text={value} className="min-w-0 max-w-full" />
							) : (
								value
							)}
						</dd>
					</div>
				))}
			</dl>
			<Surface className="min-w-0 p-3">
				<Text role="label" tone="secondary" as="h3">
					Metadata
				</Text>
				<pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-kumo-default type-tedix-label">
					{formatAuditMetadata(event.metadata)}
				</pre>
			</Surface>
		</div>
	);
}

export function AuditEmpty({ filtered }: { filtered: boolean }) {
	return (
		<ListEmpty
			icon={<ClockCounterClockwise size={20} />}
			title={
				filtered ? "No audit events match this filter" : "No audit events yet"
			}
			description={
				filtered
					? "Clear the filter to see every recorded event."
					: "Every action by a person, tedi, or service is recorded here as it happens. Events appear once someone in your organization starts working."
			}
		/>
	);
}

/** One actor the filter suggests: an id with the name the trail shows. */
export type AuditActorOption = { id: string; label: string };

/**
 * Actors suggested by the actor filter: the people, tedis and agents in the
 * events already loaded, named the way their rows are. Typing any other actor
 * id still works; the server filters on the exact id.
 */
function auditActorOptions(
	events: readonly AuditEvent[],
	tediNames: Record<string, string> = {},
	directory: ActorDirectory = new Map(),
): AuditActorOption[] {
	const options = new Map<string, AuditActorOption>();
	for (const event of events) {
		if (event.actorType === "anonymous" || options.has(event.actorId)) continue;
		const name = actorLabel(event, tediNames, directory);
		const type = actorTypeLabel(event.actorType);
		options.set(event.actorId, {
			id: event.actorId,
			label: name && name !== event.actorId ? `${name} (${type})` : type,
		});
	}
	return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function auditFilterSummary(applied: AuditFilterValues): string {
	if (!hasAuditFilters(applied)) return "All actions · all resource types";
	const parts = [
		applied.action || "Any action",
		applied.resourceType === AUDIT_ALL_RESOURCES ||
		applied.resourceType.trim() === ""
			? "All resource types"
			: sentenceCase(applied.resourceType),
		...(applied.actorId ? [`Actor ${applied.actorId}`] : []),
		...(applied.from || applied.to
			? [`${applied.from || "…"} to ${applied.to || "…"}`]
			: []),
	];
	const active = [
		applied.action.trim() !== "",
		applied.resourceType !== AUDIT_ALL_RESOURCES &&
			applied.resourceType.trim() !== "",
		applied.actorId.trim() !== "",
		applied.from !== "" || applied.to !== "",
	].filter(Boolean).length;
	return `${active} active · ${parts.join(" · ")}`;
}

/**
 * The filter form beside the facet tabs: exact-match `action`,
 * `resourceType` and actor id (the server filters with `eq`, so values must
 * match the raw strings the trail records — the tabs, the suggestions and
 * each row's title attribute surface them), plus an inclusive date range.
 * Drafts are component state; only APPLIED values live in the URL, so the
 * parent re-keys this form on the applied values to keep drafts
 * back/forward-correct.
 */
function AuditFilters({
	applied,
	actorOptions = [],
	onApply,
	onClear,
}: {
	applied: AuditFilterValues;
	actorOptions?: readonly AuditActorOption[];
	onApply: (filters: AuditFilterValues) => void;
	onClear: () => void;
}) {
	const hasApplied = hasAuditFilters(applied);
	const [mobileFiltersOpen, setMobileFiltersOpen] = useState(hasApplied);

	return (
		<>
			<Surface
				className="md:hidden"
				render={
					<Collapsible
						open={mobileFiltersOpen}
						onOpenChange={setMobileFiltersOpen}
					/>
				}
			>
				<CollapsibleTrigger className="w-full justify-between rounded-lg px-3 py-2">
					<span className="min-w-0">
						<span className="block font-medium text-kumo-default">Filters</span>
						<span className="block truncate text-kumo-subtle type-tedix-label">
							{auditFilterSummary(applied)}
						</span>
					</span>
					<CaretDown
						aria-hidden
						className={`size-4 shrink-0 transition-transform duration-tedix-standard motion-reduce:transition-none ${mobileFiltersOpen ? "rotate-180" : ""}`}
					/>
				</CollapsibleTrigger>
				<CollapsibleContent>
					<div className="border-kumo-line border-t p-3">
						<AuditFilterForm
							appearance="inline"
							applied={applied}
							actorOptions={actorOptions}
							onApply={onApply}
							onClear={onClear}
						/>
					</div>
				</CollapsibleContent>
			</Surface>
			<div className="hidden md:block">
				<AuditFilterForm
					appearance="inline"
					applied={applied}
					actorOptions={actorOptions}
					onApply={onApply}
					onClear={onClear}
				/>
			</div>
		</>
	);
}

const auditFilterFormSchema = z
	.object({
		action: z.string().trim(),
		resourceType: z.string().trim(),
		actorId: z.string().trim(),
		from: z.string(),
		to: z.string(),
	})
	.refine((value) => !value.from || !value.to || value.from <= value.to, {
		path: ["to"],
		message: "Choose a day on or after the start day.",
	});

function AuditFilterForm({
	appearance,
	applied,
	actorOptions,
	onApply,
	onClear,
}: {
	appearance?: "bounded" | "inline";
	applied: AuditFilterValues;
	actorOptions: readonly AuditActorOption[];
	onApply: (filters: AuditFilterValues) => void;
	onClear: () => void;
}) {
	const actionListId = useId();
	const actorListId = useId();
	const form = useZodForm({
		schema: auditFilterFormSchema,
		defaultValues: {
			action: applied.action,
			resourceType:
				applied.resourceType === AUDIT_ALL_RESOURCES
					? ""
					: applied.resourceType,
			actorId: applied.actorId,
			from: applied.from,
			to: applied.to,
		},
		onSubmit: ({ value }) =>
			onApply({
				...value,
				resourceType: value.resourceType || AUDIT_ALL_RESOURCES,
			}),
	});

	return (
		<PageToolbar aria-label="Audit filters" appearance={appearance}>
			<form
				className="grid w-full gap-3 sm:grid-cols-2 xl:grid-cols-[repeat(5,minmax(0,1fr))_auto] sm:items-end"
				onSubmit={(event) => {
					event.preventDefault();
					void form.handleSubmit();
				}}
			>
				<FormField form={form} name="action" label="Action">
					{(field, meta) => (
						<FormInput
							field={field}
							{...meta}
							placeholder="Choose or type an action"
							list={actionListId}
						/>
					)}
				</FormField>
				<datalist id={actionListId}>
					{Object.values(SETTINGS_AUDIT_ACTIONS).map((action) => (
						<option key={action} value={action} />
					))}
				</datalist>
				<FormField form={form} name="resourceType" label="Resource type">
					{(field, meta) => (
						<FormInput
							field={field}
							{...meta}
							placeholder="e.g. organization"
						/>
					)}
				</FormField>
				<FormField form={form} name="actorId" label="Actor">
					{(field, meta) => (
						<FormInput
							field={field}
							{...meta}
							placeholder="Choose someone or type an actor ID"
							list={actorListId}
							autoComplete="off"
						/>
					)}
				</FormField>
				<datalist id={actorListId}>
					{actorOptions.map((actor) => (
						<option key={actor.id} value={actor.id} label={actor.label} />
					))}
				</datalist>
				<FormField form={form} name="from" label="From">
					{(field, meta) => <FormInput field={field} {...meta} type="date" />}
				</FormField>
				<FormField form={form} name="to" label="To">
					{(field, meta) => <FormInput field={field} {...meta} type="date" />}
				</FormField>
				<div className="flex gap-2">
					<Button type="submit" size="sm" variant="secondary">
						Apply
					</Button>
					{hasAuditFilters(applied) ? (
						<Button type="button" size="sm" variant="ghost" onClick={onClear}>
							Clear
						</Button>
					) : null}
				</div>
			</form>
		</PageToolbar>
	);
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

type AuditExportFormat = "csv" | "jsonl";

const AUDIT_EXPORT_LABELS: Record<AuditExportFormat, string> = {
	csv: "Spreadsheet (.csv)",
	jsonl: "JSON Lines (.jsonl)",
};

function saveFile(file: File) {
	const url = URL.createObjectURL(file);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = file.name;
	anchor.click();
	URL.revokeObjectURL(url);
}

/** Downloads the events matching the applied filters, CSV first. */
export function AuditExportButton({ search }: { search: AuditSearch }) {
	const exportEvents = useMutation({
		mutationFn: (format: AuditExportFormat) =>
			osApi.audit.export({ ...auditExportFilters(search), format }),
		onSuccess: saveFile,
	});
	const truncatedAt = exportEvents.data?.name.match(
		AUDIT_EXPORT_TRUNCATED_FILENAME,
	)?.[1];
	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							variant="outline"
							disabled={exportEvents.isPending}
							aria-busy={exportEvents.isPending || undefined}
						/>
					}
				>
					<DownloadSimple size={14} />
					{exportEvents.isPending ? "Exporting…" : "Export"}
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{(["csv", "jsonl"] as const).map((format) => (
						<DropdownMenuItem
							key={format}
							disabled={exportEvents.isPending}
							onClick={() => exportEvents.mutate(format)}
						>
							{AUDIT_EXPORT_LABELS[format]}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			{truncatedAt ? (
				<span
					className="min-w-0 max-w-full text-sm text-kumo-subtle [overflow-wrap:anywhere]"
					role="status"
				>
					Exported the newest {formatCount(Number(truncatedAt))} events; narrow
					the filters to export the rest.
				</span>
			) : null}
			{exportEvents.isError ? (
				<span
					className="min-w-0 max-w-full text-sm text-kumo-danger [overflow-wrap:anywhere]"
					role="alert"
				>
					{errorMessage(
						exportEvents.error,
						"Audit events could not be exported.",
					)}
				</span>
			) : null}
		</>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function AuditPage({
	search,
	onSearchChange,
}: {
	/** Validated URL state from the route — never component state. */
	search: AuditSearch;
	onSearchChange: (next: Partial<AuditSearch>) => void;
}) {
	useOsFormattingPreferences();
	const surface = getOsSurface("audit");
	const facet = search.resourceType;
	const defaultView = isDefaultAuditSearch(search);
	const [inspectedEvent, setInspectedEvent] = useState<AuditEvent | null>(null);

	// The unfiltered newest-first page is both the default view and the source
	// of the facet values (resourceType is an open string in the contract).
	const events = useQuery(auditSearchQueryOptions({ limit: AUDIT_PAGE_SIZE }));

	// Filtering and paging are server-side (contract filters + cursor), so a
	// narrowed view surfaces events beyond the first unfiltered page. The
	// input-derived key keeps every filter/page combination a distinct cache
	// entry; keepPreviousData holds the current rows while the next page loads.
	const filteredEvents = useQuery({
		...auditSearchQueryOptions(auditSearchInput(search)),
		enabled: !defaultView,
		placeholderData: keepPreviousData,
		staleTime: 15_000,
	});

	const activeQuery = defaultView ? events : filteredEvents;
	const tediNames = useTediNames();
	const directory = useContext(WorkActorDirectoryContext);
	const actorOptions = useMemo(
		() =>
			auditActorOptions(
				[...(events.data?.data ?? []), ...(filteredEvents.data?.data ?? [])],
				tediNames,
				directory,
			),
		[events.data, filteredEvents.data, tediNames, directory],
	);

	const facets = useMemo(
		() => resourceTypeFacets(events.data?.data ?? []),
		[events.data],
	);
	// Keep the selected facet addressable even if a base refetch drops it from
	// the top-N (or it was typed into the escape hatch) — a Tabs value must
	// always have its trigger.
	const facetTabs =
		facet === AUDIT_ALL_RESOURCES || facets.includes(facet)
			? facets
			: [...facets, facet];
	const filtered = hasAuditFilters(search);

	return (
		<PageShell
			title={surface.label}
			description={surface.description}
			actions={
				<>
					<Button
						variant="outline"
						disabled={activeQuery.isFetching}
						icon={<ArrowClockwise size={14} />}
						loading={activeQuery.isFetching}
						onClick={() => void activeQuery.refetch()}
					>
						Refresh
					</Button>
					<AuditExportButton search={search} />
				</>
			}
		>
			<ListLayout>
				<SectionEyebrow
					variant="console"
					title="Events"
					count={activeQuery.data?.pagination.total}
					// The facet filter composes into the heading row, mirroring the
					// Activity status tabs. It only appears once there is something
					// to narrow by.
					actions={
						facets.length > 1 ? (
							<KumoTabs
								aria-label="Resource type"
								value={facet}
								onValueChange={(value) =>
									onSearchChange({
										resourceType: value as string,
										page: 1,
										cursors: [],
									})
								}
								className="shrink-0"
								tabs={[
									{ value: AUDIT_ALL_RESOURCES, label: "All" },
									...facetTabs.map((type) => ({
										value: type,
										label: sentenceCase(type),
									})),
								]}
							/>
						) : undefined
					}
				/>
				<AuditFilters
					// Re-key on the applied values so a back/forward navigation
					// reseeds the drafts from the URL instead of showing stale text.
					key={[
						search.action,
						search.resourceType,
						search.actorId,
						search.from,
						search.to,
					].join("\u0000")}
					applied={search}
					actorOptions={actorOptions}
					onApply={(filters) =>
						onSearchChange({ ...filters, page: 1, cursors: [] })
					}
					onClear={() =>
						onSearchChange({ ...AUDIT_DEFAULT_FILTERS, page: 1, cursors: [] })
					}
				/>
				<ListState
					query={activeQuery}
					label="audit events"
					isEmpty={activeQuery.data?.data.length === 0 && search.page <= 1}
					empty={<AuditEmpty filtered={filtered} />}
				>
					{() => {
						const data = activeQuery.data;
						return data ? (
							<>
								{data.data.length === 0 ? (
									<AuditEmpty filtered={filtered} />
								) : null}
								<div aria-busy={activeQuery.isFetching || undefined}>
									<AuditEventTable
										events={data.data}
										tediNames={tediNames}
										onInspect={setInspectedEvent}
									/>
									<Collection aria-label="Audit events" className="lg:hidden">
										{data.data.map((event) => (
											<AuditEventRow
												key={event.id}
												event={event}
												tediNames={tediNames}
												onInspect={setInspectedEvent}
											/>
										))}
									</Collection>
								</div>
								{(search.page > 1 || data.pagination.hasMore) && (
									<nav
										aria-label="Audit pages"
										className="flex items-center justify-between gap-3 border-kumo-hairline border-t pt-3"
									>
										<Text role="caption">
											{formatCount(data.pagination.total)} events · Page{" "}
											{formatCount(search.page)}
										</Text>
										<div className="flex gap-2">
											<Button
												variant="outline"
												disabled={search.page <= 1 || activeQuery.isFetching}
												onClick={() =>
													onSearchChange({
														page: search.page - 1,
														cursors: search.cursors?.slice(0, -1) ?? [],
													})
												}
											>
												Previous
											</Button>
											<Button
												variant="outline"
												disabled={
													!data.pagination.nextCursor || activeQuery.isFetching
												}
												onClick={() => {
													const cursor = data.pagination.nextCursor;
													if (cursor)
														onSearchChange({
															page: search.page + 1,
															cursors: [...(search.cursors ?? []), cursor],
														});
												}}
											>
												Next
											</Button>
										</div>
									</nav>
								)}
							</>
						) : null;
					}}
				</ListState>
			</ListLayout>
			<Dialog
				open={inspectedEvent !== null}
				onOpenChange={(open) => {
					if (!open) setInspectedEvent(null);
				}}
			>
				{inspectedEvent && (
					<DialogContent size="lg">
						<DialogHeader>
							<DialogTitle>Audit event</DialogTitle>
							<DialogDescription>
								{auditActionLabel(inspectedEvent.action)} ·{" "}
								<time dateTime={inspectedEvent.timestamp}>
									{absoluteTime(inspectedEvent.timestamp)}
								</time>
							</DialogDescription>
						</DialogHeader>
						<AuditEventDetails event={inspectedEvent} tediNames={tediNames} />
					</DialogContent>
				)}
			</Dialog>
		</PageShell>
	);
}
