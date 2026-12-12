import {
	CalendarResourcePicker,
	calendarResourceSelection,
} from "./calendar-resource-picker";
import type { OsWorkspaceResourceSelection } from "@tedix/api-contract/schemas/os-workspaces";
import {
	DownloadSimple,
	Plus,
	Trash,
	UploadSimple,
} from "@phosphor-icons/react";
import type {
	OsBlueprintGalleryItem,
	OsBlueprintVisibility,
	OsBlueprintWithVisibility,
} from "@tedix/api-contract/contracts/os-workspaces";
import type {
	OsBlueprintDefinition,
	OsBlueprintExport,
	OsBlueprintPreflight,
	OsBlueprintResourceBinding,
	OsBlueprintRevision,
	OsBlueprintStatus,
} from "@tedix/api-contract/schemas/os-workspaces";
import { OsBlueprintExportSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm, useStore } from "@tanstack/react-form";
import { getOsSurface } from "@/lib/os-navigation";
import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import {
	DetailLayout,
	ListLayout,
	PageShell,
} from "@/components/kumo/page-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { blueprintShareUrl } from "@/components/blueprint-landing-page";
import { BlueprintProvisioningApply } from "@/components/blueprint-provisioning-apply";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	PageBack,
	PageSection,
	PageToolbar,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { SearchInput } from "@/components/kumo/search-input";
import { Input } from "@/components/kumo/input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import {
	BLUEPRINTS_LIST_LIMIT,
	BLUEPRINT_GALLERY_LIMIT,
	blueprintDetailQueryOptions,
	blueprintRevisionsQueryOptions,
	blueprintGalleryQueryOptions,
	blueprintListQueryOptions,
	osQuery,
	osQueryKeys,
} from "@/lib/os-query-options";
import {
	useOsFormattingPreferences,
	formatCount,
	sentenceCase,
} from "@/lib/format";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { absoluteTime, relativeTime } from "@/lib/time";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

const STATUS_VARIANTS: Record<OsBlueprintStatus, BadgeVariant> = {
	draft: "info",
	published: "success",
	archived: "secondary",
};

/** Initial owned-library window; expands in the same calm rhythm as Apps. */
const BLUEPRINTS_VISIBLE_PAGE_SIZE = 15;

function blueprintStatusVariant(status: OsBlueprintStatus): BadgeVariant {
	return STATUS_VARIANTS[status];
}

/** Why a template archive, restore or delete was refused, in plain words. */
export function templateActionRefusal(
	error: unknown,
	action: "archive" | "restore" | "delete",
): string {
	if (isAuthorizationError(error))
		return `You are not allowed to ${action} this template. Ask an organization admin (permission os:admin) to do it.`;
	return errorMessage(
		error,
		`Something went wrong and we could not ${action} this template.`,
	);
}

function revisionIndicator(currentRevisionId: string | null): string {
	return currentRevisionId ? "Version saved" : "No version yet";
}

/**
 * One line describing exactly what the revision pinned. It counts declarations
 * — it never claims any of them resolved; that is the preflight verb's answer.
 */
export function requirementsSummaryText(
	requirements: OsBlueprintDefinition["requirements"],
): string {
	if (!requirements) return "no saved requirements";
	const parts = [
		`${formatCount(requirements.skills.length)} saved skills`,
		`${formatCount(requirements.connections.length)} connections`,
		`${formatCount(requirements.policies.length)} rules`,
	];
	if ((requirements.resources ?? []).length > 0) {
		parts.push(
			`${formatCount(requirements.resources?.length ?? 0)} saved resources`,
		);
	}
	if (requirements.steward) {
		parts.push(`maintained by ${requirements.steward.tediSlug}`);
	}
	if (requirements.runtime) parts.push("run limits");
	if (requirements.layout) {
		parts.push(
			`${formatCount(requirements.layout.placements.length)} app positions`,
		);
	}
	if (requirements.outputs.length > 0) {
		parts.push(`${formatCount(requirements.outputs.length)} documents`);
	}
	return parts.join(" · ");
}

function RequirementsSummary({
	requirements,
}: {
	requirements: OsBlueprintDefinition["requirements"];
}) {
	useOsFormattingPreferences();
	return (
		<Text role="label" tone="secondary" className="m-0">
			{requirementsSummaryText(requirements)}
			{requirements
				? ". Saved requirements stay with this version. Check the setup before creating a workspace."
				: "."}
		</Text>
	);
}

/** Comma- or newline-separated operator input → trimmed, non-empty entries. */
function parseListInput(value: string): string[] {
	return value
		.split(/[\n,]/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

export interface GadgetDraft {
	/** Local-only React key; never sent to the API. */
	id: string;
	name: string;
	entry: string;
	capabilities: string;
	notes: string;
	// Keep recursive manifest config out of TanStack Form's field-path types.
	sourceJson?: string;
}

export interface DefinitionDraft {
	gadgets: GadgetDraft[];
	/**
	 * The revision's version-pinned dependency declaration, carried through the
	 * editor untouched. Pins are authored through the API/MCP `revise` verb (they
	 * are structured `skillId`+`revision` / `(scope, slug, version)` references,
	 * not operator free text), so this surface preserves them verbatim rather
	 * than round-tripping them through comma-separated inputs that could not
	 * express a pin.
	 */
	requirements: OsBlueprintDefinition["requirements"];
	/** Skills the blueprint carries as source; preserved verbatim, like requirements. */
	skills?: OsBlueprintDefinition["skills"];
}

let gadgetDraftSeq = 0;

function newGadgetDraft(): GadgetDraft {
	gadgetDraftSeq += 1;
	return {
		id: `gadget-draft-${gadgetDraftSeq}`,
		name: "",
		entry: "",
		capabilities: "",
		notes: "",
	};
}

export function definitionToDraft(
	definition: OsBlueprintDefinition | null,
): DefinitionDraft {
	if (!definition) {
		return { gadgets: [], requirements: null };
	}
	return {
		gadgets: definition.gadgets.map((gadget) => ({
			...newGadgetDraft(),
			sourceJson: JSON.stringify(gadget),
			name: gadget.name,
			entry: gadget.manifest.entry,
			capabilities: gadget.manifest.capabilities.join(", "),
			notes: gadget.manifest.notes ?? "",
		})),
		requirements: definition.requirements,
		...(definition.skills ? { skills: definition.skills } : {}),
	};
}

export function draftToDefinition(
	draft: DefinitionDraft,
): OsBlueprintDefinition {
	return {
		gadgets: draft.gadgets.map((gadget) => {
			const notes = gadget.notes.trim();
			const source: OsBlueprintDefinition["gadgets"][number] | undefined =
				gadget.sourceJson ? JSON.parse(gadget.sourceJson) : undefined;
			const manifest = {
				...source?.manifest,
				capabilities: parseListInput(gadget.capabilities),
				entry: gadget.entry.trim(),
				...(notes ? { notes } : {}),
			};
			if (!notes) delete manifest.notes;
			return {
				name: gadget.name.trim(),
				manifest,
				...(source?.files ? { files: source.files } : {}),
			};
		}),
		...(draft.skills ? { skills: draft.skills } : {}),
		requirements: draft.requirements,
	};
}

/** The contract requires a non-empty name and entry on every declared gadget. */
function draftValidationError(draft: DefinitionDraft): string | null {
	for (const [index, gadget] of draft.gadgets.entries()) {
		if (!gadget.name.trim()) return `App ${index + 1} needs a name`;
		if (!gadget.entry.trim()) return `App ${index + 1} needs an entry point`;
	}
	return null;
}

/** Matches the typed oRPC CONFLICT error (lost revision CAS / taken name). */
export function isConflictError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "CONFLICT"
	);
}

function blueprintPackageFilename(name: string, revision: number): string {
	const safeName = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `${safeName || "blueprint"}-r${revision}.tedix-blueprint.json`;
}

function serializeBlueprintPackage(value: OsBlueprintExport): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

function downloadBlueprintPackage(
	value: OsBlueprintExport,
	name: string,
	revision: number,
) {
	const url = URL.createObjectURL(
		new Blob([serializeBlueprintPackage(value)], {
			type: "application/json;charset=utf-8",
		}),
	);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = blueprintPackageFilename(name, revision);
	anchor.click();
	URL.revokeObjectURL(url);
}

async function readBlueprintPackageFile(file: File): Promise<string> {
	if (typeof file.text === "function") return file.text();
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.addEventListener("load", () => resolve(String(reader.result ?? "")));
		reader.addEventListener("error", () =>
			reject(new Error("The selected package could not be read.")),
		);
		reader.readAsText(file);
	});
}

// ---------------------------------------------------------------------------
// Presentational subcomponents (exported for tests)
// ---------------------------------------------------------------------------

const BlueprintIcon = SURFACE_ICONS.blueprints;

function BlueprintsEmpty() {
	return (
		<ListEmpty
			icon={<BlueprintIcon size={20} />}
			title="No templates yet"
			description="Save a workspace setup once, then reuse its apps, skills and connections for new workspaces. Choose New template to start, or browse Explore."
		/>
	);
}

function BlueprintStatus({
	blueprint,
}: {
	blueprint: OsBlueprintWithVisibility;
}) {
	return (
		<Badge
			variant={blueprintStatusVariant(blueprint.status)}
			data-status={blueprint.status}
		>
			{sentenceCase(blueprint.status)}
		</Badge>
	);
}

function BlueprintName({
	blueprint,
	onOpen,
}: {
	blueprint: OsBlueprintWithVisibility;
	onOpen: () => void;
}) {
	return (
		<Button
			variant="ghost"
			multiline
			onClick={onOpen}
			className="min-w-0 max-w-full justify-start gap-3 text-left"
		>
			<IconFrame aria-hidden size="sm">
				<BlueprintIcon size={16} />
			</IconFrame>
			<span className="grid min-w-0 gap-0.5">
				<Text as="strong" role="body" weight="medium" truncate>
					{blueprint.name}
				</Text>
				{blueprint.description && (
					<Text as="span" role="label" tone="secondary" truncate>
						{blueprint.description}
					</Text>
				)}
			</span>
		</Button>
	);
}

function BlueprintUpdated({
	blueprint,
}: {
	blueprint: OsBlueprintWithVisibility;
}) {
	return (
		<time
			dateTime={blueprint.updatedAt}
			title={absoluteTime(blueprint.updatedAt)}
		>
			{relativeTime(blueprint.updatedAt)}
		</time>
	);
}

function BlueprintTable({
	items,
	onSelect,
}: {
	items: OsBlueprintWithVisibility[];
	onSelect: (id: string) => void;
}) {
	const name = (blueprint: OsBlueprintWithVisibility) => (
		<BlueprintName
			blueprint={blueprint}
			onOpen={() => onSelect(blueprint.id)}
		/>
	);
	const actions = (blueprint: OsBlueprintWithVisibility) => (
		<DropdownMenuItem onClick={() => onSelect(blueprint.id)}>
			Open template
		</DropdownMenuItem>
	);
	const actionsLabel = (blueprint: OsBlueprintWithVisibility) =>
		`Actions for ${blueprint.name}`;
	const columns: TableColumn<OsBlueprintWithVisibility>[] = [
		{ header: "Name", accessor: name, width: "46%", cellClassName: "min-w-0" },
		{
			header: "Status",
			accessor: (blueprint) => <BlueprintStatus blueprint={blueprint} />,
		},
		{
			header: "Visibility",
			accessor: (blueprint) =>
				blueprint.visibility === "catalog" ? "In gallery" : "Organization",
		},
		{
			header: "Definition",
			accessor: (blueprint) => revisionIndicator(blueprint.currentRevisionId),
		},
		{
			header: "Updated",
			accessor: (blueprint) => <BlueprintUpdated blueprint={blueprint} />,
		},
	];

	return (
		<DataTable
			data={items}
			columns={columns}
			rowKey="id"
			scrollLabel="Owned templates"
			collectionLabel="Owned templates"
			tableClassName="table-fixed"
			rowActions={actions}
			rowActionsLabel={actionsLabel}
			collectionItem={(blueprint) => (
				<li className="flex min-w-0 items-start gap-2 p-2">
					<div className="grid min-w-0 flex-1 justify-items-start gap-1">
						{name(blueprint)}
						<div className="flex min-w-0 flex-wrap items-center gap-2 px-2 text-kumo-subtle type-tedix-label">
							<BlueprintStatus blueprint={blueprint} />
							{blueprint.visibility === "catalog" && <span>In gallery</span>}
							<BlueprintUpdated blueprint={blueprint} />
						</div>
					</div>
					<RowActionsMenu label={actionsLabel(blueprint)}>
						{actions(blueprint)}
					</RowActionsMenu>
				</li>
			)}
		/>
	);
}

function EditorLabel({ children }: { children: ReactNode }) {
	return (
		<Text
			as="span"
			className="text-kumo-subtle uppercase tracking-[0.8px]"
			role="caption"
			weight="semibold"
		>
			{children}
		</Text>
	);
}

// ---------------------------------------------------------------------------
// Create form
// ---------------------------------------------------------------------------

const createBlueprintSchema = z.object({
	name: z.string().trim().min(1, "Enter a Template name.").max(120),
	description: z.string().trim().max(2_000),
});

function CreateBlueprintForm({
	onCreated,
	onCancel,
}: {
	onCreated: (blueprint: OsBlueprintWithVisibility) => void;
	onCancel: () => void;
}) {
	const queryClient = useQueryClient();

	const create = useMutation({
		mutationFn: (value: z.output<typeof createBlueprintSchema>) =>
			osApi.osWorkspaces.blueprints.create({
				name: value.name,
				description: value.description || undefined,
			}),
		onSuccess: ({ blueprint }) => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			onCreated(blueprint);
		},
	});
	const form = useZodForm({
		schema: createBlueprintSchema,
		defaultValues: { name: "", description: "" },
		validateOn: "submit",
		onSubmit: ({ value }) => {
			create.mutate(value);
		},
	});

	return (
		<Surface
			render={<form />}
			className="grid w-full max-w-2xl min-w-0 gap-4 p-4"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>New template</EditorLabel>
			<FormField form={form} name="name" label="Name">
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						aria-label="Template name"
						maxLength={120}
					/>
				)}
			</FormField>
			<FormField form={form} name="description" label="Description" optional>
				{(field, meta) => (
					<FormTextarea
						field={field}
						{...meta}
						aria-label="Template description"
						maxLength={2_000}
					/>
				)}
			</FormField>
			<div className="flex flex-wrap items-center justify-end gap-2">
				<Button type="button" variant="outline" onClick={onCancel}>
					Cancel
				</Button>
				<Button disabled={create.isPending} type="submit">
					{create.isPending ? "Creating…" : "Create template"}
				</Button>
			</div>
			{create.isError && (
				<Alert variant="destructive">
					<AlertTitle>Creating the template failed</AlertTitle>
					<AlertDescription>
						{errorMessage(create.error, "Could not create a draft template.")}
					</AlertDescription>
				</Alert>
			)}
		</Surface>
	);
}

// ---------------------------------------------------------------------------
// Definition editor (draft blueprints only)
// ---------------------------------------------------------------------------

function DefinitionEditor({
	blueprintId,
	currentRevision,
}: {
	blueprintId: string;
	currentRevision: OsBlueprintRevision | null;
}) {
	const queryClient = useQueryClient();
	const defaultValues = useMemo(
		() => definitionToDraft(currentRevision?.definition ?? null),
		[currentRevision],
	);
	const form = useForm({
		defaultValues,
		onSubmit: ({ value }) => revise.mutate(draftToDefinition(value)),
	});
	useEffect(() => {
		form.reset(defaultValues);
	}, [defaultValues, form]);
	const draft = useStore(form.store, (state) => state.values);
	const validationError = draftValidationError(draft);

	const revise = useMutation({
		mutationFn: (definition: OsBlueprintDefinition) =>
			osApi.osWorkspaces.blueprints.revise({
				blueprintId,
				definition,
				expectedRevision: currentRevision?.revision ?? 0,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		},
	});

	const reloadLatest = () => {
		revise.reset();
		queryClient.invalidateQueries({
			queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
		});
	};

	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>Definition</EditorLabel>
			{draft.gadgets.length === 0 && (
				<Text role="label" tone="secondary" className="m-0">
					No apps declared yet.
				</Text>
			)}
			<form.Field name="gadgets" mode="array">
				{(gadgetsField) =>
					draft.gadgets.length > 0 && (
						<ul className="m-0 grid list-none gap-3 p-0">
							{draft.gadgets.map((gadget, index) => (
								<Surface
									render={<li />}
									key={gadget.id}
									className="grid gap-2 p-3"
								>
									<div className="flex items-center justify-between gap-2">
										<Text as="span" role="label" tone="secondary">
											App {index + 1}
										</Text>
										<Button
											size="icon-sm"
											variant="ghost"
											aria-label={`Remove app ${index + 1}`}
											onClick={() => gadgetsField.removeValue(index)}
										>
											<Trash size={14} />
										</Button>
									</div>
									{(["name", "entry", "capabilities"] as const).map((key) => (
										<FormField
											key={key}
											form={form}
											name={`gadgets[${index}].${key}`}
											label={
												key === "entry" ? "Entry point" : sentenceCase(key)
											}
										>
											{(field, meta) => (
												<FormInput
													field={field}
													{...meta}
													aria-label={`App ${index + 1} ${key}`}
													placeholder={
														key === "entry" ? "gadgets/report.tsx" : undefined
													}
												/>
											)}
										</FormField>
									))}
									<FormField
										form={form}
										name={`gadgets[${index}].notes`}
										label="Notes"
										optional
									>
										{(field, meta) => (
											<FormTextarea
												field={field}
												{...meta}
												aria-label={`App ${index + 1} notes`}
											/>
										)}
									</FormField>
								</Surface>
							))}
						</ul>
					)
				}
			</form.Field>
			<Button
				size="sm"
				variant="outline"
				className="w-fit"
				onClick={() => form.pushFieldValue("gadgets", newGadgetDraft())}
			>
				<Plus size={14} />
				Add app
			</Button>
			<div className="grid gap-1">
				<EditorLabel>Pinned requirements</EditorLabel>
				<RequirementsSummary requirements={draft.requirements} />
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					disabled={validationError !== null || revise.isPending}
					type="submit"
				>
					{revise.isPending ? "Saving…" : "Save definition"}
				</Button>
				{validationError && (
					<Text as="span" role="label" tone="secondary">
						{validationError}
					</Text>
				)}
			</div>
			{revise.isError &&
				(isConflictError(revise.error) ? (
					<Alert variant="destructive">
						<AlertTitle>A newer version was saved</AlertTitle>
						<AlertDescription>
							A newer revision was recorded while you were editing — reload the
							latest definition and re-apply your changes.
						</AlertDescription>
						<Button
							size="sm"
							variant="outline"
							className="mt-2 w-fit"
							onClick={reloadLatest}
						>
							Reload latest
						</Button>
					</Alert>
				) : (
					<Alert variant="destructive">
						<AlertTitle>Saving the definition failed</AlertTitle>
						<AlertDescription>
							{errorMessage(
								revise.error,
								"Could not save your template changes.",
							)}
						</AlertDescription>
					</Alert>
				))}
		</form>
	);
}

// ---------------------------------------------------------------------------
// Instantiate form (published blueprints only)
// ---------------------------------------------------------------------------

interface InstantiateSuccess {
	workspaceId: string;
	workspaceName: string;
	gadgetCount: number;
}

/** The instantiate result subset the form reports back; both blueprint verbs return it. */
interface InstantiateResult {
	workspace: { id: string; name: string };
	gadgets: unknown[];
}

function BlueprintSetupCheck({
	preflight,
}: {
	preflight: OsBlueprintPreflight;
}) {
	const title: Record<OsBlueprintPreflight["status"], string> = {
		not_configured: "No setup requirements declared",
		ready: "Ready to create",
		needs_consent: "Connections need consent after creation",
		needs_configuration: "Select the required resources",
		blocked: "Pinned requirements need attention",
	};
	const connections = preflight.requirements?.connections ?? [];
	return (
		<Surface
			className="grid gap-2 p-3"
			data-preflight-status={preflight.status}
		>
			<Text as="strong" role="label" tone="strong">
				{title[preflight.status]}
			</Text>
			<Text role="label" tone="secondary" className="m-0">
				Revision {preflight.revision} checked for this organization. Creation
				will check again before writing the workspace.
			</Text>
			{preflight.decisions.length > 0 && (
				<ul className="m-0 grid gap-1 pl-4 type-tedix-body text-kumo-subtle">
					{preflight.decisions.map((decision, index) => (
						<li key={`${decision.kind}:${decision.subject}:${index}`}>
							{sentenceCase(decision.kind.replaceAll("_", " "))}:{" "}
							{decision.subject} —{" "}
							{sentenceCase(decision.verdict.replaceAll("_", " "))}.{" "}
							{decision.reason}
						</li>
					))}
				</ul>
			)}
			{connections.length > 0 && preflight.consentReasons.length > 0 && (
				<div className="flex flex-wrap gap-3">
					{connections.some(
						(connection) => connection.tokenScope === "tenant",
					) && (
						<Link href="/admin/connections">
							Manage organization connections
						</Link>
					)}
					{connections.some(
						(connection) => connection.tokenScope === "user",
					) && (
						<Link href="/account/connections">Manage personal connections</Link>
					)}
				</div>
			)}
		</Surface>
	);
}

/** What installing a Template puts in the new workspace, by plain names. */
export interface BlueprintAdditions {
	apps: string[];
	documents: string[];
	skills: string[];
	steward?: string;
}

function blueprintAdditionsFromDefinition(
	definition: OsBlueprintDefinition,
): BlueprintAdditions {
	const requirements = definition.requirements;
	const carried = (definition.skills ?? []).map((skill) => skill.title);
	const pinned = (requirements?.skills ?? []).map((skill) => skill.slug);
	return {
		apps: definition.gadgets.map((gadget) => gadget.name),
		documents: (requirements?.outputs ?? []).map((output) => output.title),
		skills: [...new Set([...carried, ...pinned])],
		steward: requirements?.steward?.tediSlug,
	};
}

function BlueprintWillAdd({ additions }: { additions: BlueprintAdditions }) {
	const groups: Array<[string, string[]]> = [
		["Apps", additions.apps],
		["Documents", additions.documents],
		["Skills", additions.skills],
		["Maintained by", additions.steward ? [additions.steward] : []],
	];
	const shown = groups.filter(([, names]) => names.length > 0);
	return (
		<div className="grid gap-2" data-testid="blueprint-will-add">
			<EditorLabel>What will be added</EditorLabel>
			{shown.length === 0 ? (
				<Text role="label" tone="secondary" className="m-0">
					An empty workspace. Nothing else is added.
				</Text>
			) : (
				<Surface className="grid gap-1 p-3">
					{shown.map(([label, names]) => (
						<Text key={label} role="label" tone="secondary" className="m-0">
							<strong className="text-kumo-strong">{label}:</strong>{" "}
							{names.join(", ")}
						</Text>
					))}
				</Surface>
			)}
		</div>
	);
}

/**
 * Workspace-name input plus instantiate button, shared by the own-blueprint
 * detail panel (`blueprints.instantiate`) and the Explore gallery cards
 * (`blueprints.instantiateFromGallery`) — only the request differs.
 */
function InstantiateForm({
	request,
	blueprintId,
	revisionId,
	resourceRequirements = [],
	nameFieldLabel = "Workspace name",
	successNote,
	additions,
}: {
	request: (
		workspaceName: string,
		resourceBindings: OsBlueprintResourceBinding[],
	) => Promise<InstantiateResult>;
	blueprintId?: string;
	revisionId?: string;
	resourceRequirements?: NonNullable<
		OsBlueprintDefinition["requirements"]
	>["resources"];
	nameFieldLabel?: string;
	successNote?: string;
	additions?: BlueprintAdditions;
}) {
	useOsFormattingPreferences();
	const [success, setSuccess] = useState<InstantiateSuccess | null>(null);
	const [calendarSelections, setCalendarSelections] = useState<
		Record<
			string,
			OsWorkspaceResourceSelection & { connectionInstanceId: string }
		>
	>({});
	const defaultValues = useMemo(
		() => ({
			workspaceName: "",
			resourceSelections: {} as Record<
				string,
				{ providerResourceId: string; name: string }
			>,
		}),
		[],
	);
	const form = useForm({
		defaultValues,
		onSubmit: ({ value }) => instantiate.mutate(value),
	});
	const { workspaceName, resourceSelections } = useStore(
		form.store,
		(state) => state.values,
	);
	const bindings = (resourceRequirements ?? []).map((requirement) => ({
		slot: requirement.slot,
		selection: calendarSelections[requirement.slot] ?? {
			providerId: requirement.providerId,
			connectionScope:
				requirement.tokenScope === "user"
					? ("user" as const)
					: ("tenant" as const),
			requiredScopes: requirement.scopes,
			resourceType: requirement.resourceType,
			providerResourceId:
				resourceSelections[requirement.slot]?.providerResourceId.trim() ?? "",
			name: resourceSelections[requirement.slot]?.name.trim() ?? "",
			metadata: {},
		},
	}));
	const resourcesComplete = bindings.every(
		(binding) =>
			binding.selection.providerResourceId.length > 0 &&
			binding.selection.name.length > 0,
	);
	const preflight = useQuery({
		...osQuery.osWorkspaces.blueprints.preflight.queryOptions({
			input: {
				blueprintId: blueprintId ?? "",
				resourceBindings: bindings.filter(
					(binding) =>
						binding.selection.providerResourceId.length > 0 &&
						binding.selection.name.length > 0,
				),
			},
		}),
		enabled: Boolean(blueprintId),
		retry: false,
	});
	const currentPreflight =
		preflight.data?.preflight &&
		preflight.data.preflight.revisionId === revisionId
			? preflight.data.preflight
			: null;
	const preflightBlocksInstantiation =
		Boolean(blueprintId) &&
		(preflight.isPending ||
			(preflight.isSuccess && currentPreflight === null) ||
			(currentPreflight !== null && !currentPreflight.instantiateAllowed));

	const instantiate = useMutation({
		mutationFn: (value: {
			workspaceName: string;
			resourceSelections: Record<
				string,
				{ providerResourceId: string; name: string }
			>;
		}) => {
			const submittedBindings = (resourceRequirements ?? []).map(
				(requirement) => ({
					slot: requirement.slot,
					selection: calendarSelections[requirement.slot] ?? {
						providerId: requirement.providerId,
						connectionScope:
							requirement.tokenScope === "user"
								? ("user" as const)
								: ("tenant" as const),
						requiredScopes: requirement.scopes,
						resourceType: requirement.resourceType,
						providerResourceId:
							value.resourceSelections[
								requirement.slot
							]?.providerResourceId.trim() ?? "",
						name: value.resourceSelections[requirement.slot]?.name.trim() ?? "",
						metadata: {},
					},
				}),
			);
			return request(value.workspaceName.trim(), submittedBindings);
		},
		onSuccess: (result) => {
			setSuccess({
				workspaceId: result.workspace.id,
				workspaceName: result.workspace.name,
				gadgetCount: result.gadgets.length,
			});
			form.reset();
			setCalendarSelections({});
		},
	});

	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			{additions && <BlueprintWillAdd additions={additions} />}
			{blueprintId && (
				<div className="grid gap-2" aria-live="polite">
					<EditorLabel>Setup check</EditorLabel>
					{preflight.isPending && (
						<Text role="label" tone="secondary" className="m-0">
							Checking this Template against your organization…
						</Text>
					)}
					{preflight.isError && (
						<LoadError
							title="Setup check unavailable"
							error={preflight.error}
							onRetry={() => void preflight.refetch()}
							retrying={preflight.isFetching}
						/>
					)}
					{preflight.isSuccess &&
						preflight.data?.preflight &&
						!currentPreflight && (
							<Text role="label" tone="error" className="m-0">
								The Template revision changed. Reload this Template before
								creating a workspace.
							</Text>
						)}
					{currentPreflight && (
						<BlueprintSetupCheck preflight={currentPreflight} />
					)}
				</div>
			)}
			{(resourceRequirements ?? []).map((requirement) => (
				<Surface key={requirement.slot} className="grid gap-2 p-3">
					<div className="flex flex-wrap items-center gap-2">
						<EditorLabel>{requirement.label}</EditorLabel>
						<Badge variant="outline">
							{requirement.providerId} · {requirement.resourceType}
						</Badge>
					</div>
					{calendarSelections[requirement.slot] && (
						<Text as="p">
							Selected: {calendarSelections[requirement.slot]!.name}
						</Text>
					)}
					{requirement.resourceType === "calendar" ? (
						<CalendarResourcePicker
							providerId={requirement.providerId}
							tokenScope={requirement.tokenScope}
							onSelect={(choice) =>
								setCalendarSelections((current) => ({
									...current,
									[requirement.slot]: {
										...calendarResourceSelection(choice),
										requiredScopes: requirement.scopes,
									},
								}))
							}
						/>
					) : (
						<>
							{(["providerResourceId", "name"] as const).map((key) => (
								<FormField
									key={key}
									form={form}
									name={`resourceSelections.${requirement.slot}.${key}`}
									label={
										key === "providerResourceId"
											? "Provider resource ID"
											: "Display name"
									}
								>
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											aria-label={`${requirement.label} ${key === "providerResourceId" ? "provider resource ID" : "display name"}`}
										/>
									)}
								</FormField>
							))}
						</>
					)}
				</Surface>
			))}
			<div className="flex flex-wrap items-center gap-2">
				<FormField form={form} name="workspaceName" label={nameFieldLabel}>
					{(field, meta) => (
						<FormInput field={field} {...meta} aria-label={nameFieldLabel} />
					)}
				</FormField>
				<Button
					size="sm"
					disabled={
						!workspaceName.trim() ||
						!resourcesComplete ||
						preflightBlocksInstantiation ||
						instantiate.isPending
					}
					type="submit"
				>
					{instantiate.isPending ? "Creating…" : "Create workspace"}
				</Button>
			</div>
			{instantiate.isError &&
				(isConflictError(instantiate.error) ? (
					<Text role="label" tone="error" className="m-0">
						That workspace name is already taken — pick another.
					</Text>
				) : (
					<Alert variant="destructive">
						<AlertTitle>Couldn't create workspace</AlertTitle>
						<AlertDescription>
							{errorMessage(
								instantiate.error,
								"Could not create a workspace from this template.",
							)}
						</AlertDescription>
					</Alert>
				))}
			{success && (
				<div className="grid gap-1">
					<Text role="label" tone="secondary" className="m-0">
						Created workspace{" "}
						<strong className="text-kumo-strong">
							{success.workspaceName}
						</strong>{" "}
						({success.workspaceId}) with {formatCount(success.gadgetCount)}{" "}
						{success.gadgetCount === 1 ? "app" : "apps"}.
						{successNote ? ` ${successNote}` : ""}
					</Text>
					<Link href={`/workspace/${success.workspaceId}`} className="w-fit">
						Open workspace
					</Link>
				</div>
			)}
		</form>
	);
}

// ---------------------------------------------------------------------------
// Detail panel
// ---------------------------------------------------------------------------

function DefinitionSummary({
	definition,
}: {
	definition: OsBlueprintDefinition;
}) {
	useOsFormattingPreferences();
	return (
		<Text role="label" tone="secondary" className="m-0">
			{formatCount(definition.gadgets.length)}{" "}
			{definition.gadgets.length === 1 ? "app" : "apps"} ·{" "}
			{requirementsSummaryText(definition.requirements)}
		</Text>
	);
}

function BlueprintDetail({
	blueprintId,
	onBack,
}: {
	blueprintId: string;
	onBack: () => void;
}) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const detail = useQuery(blueprintDetailQueryOptions(blueprintId));
	const revisions = useQuery(blueprintRevisionsQueryOptions(blueprintId));

	const publish = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.publish({ blueprintId }),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintRevisionsQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		},
	});

	const setVisibility = useMutation({
		mutationFn: (visibility: OsBlueprintVisibility) =>
			osApi.osWorkspaces.blueprints.setVisibility({ blueprintId, visibility }),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			queryClient.invalidateQueries({
				queryKey: blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT)
					.queryKey,
			});
		},
	});

	const [confirming, setConfirming] = useState<"archive" | "delete" | null>(
		null,
	);
	const refreshAfterChange = () => {
		queryClient.invalidateQueries({
			queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
		});
		queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		queryClient.invalidateQueries({
			queryKey: blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT).queryKey,
		});
	};
	const archive = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.archive({ blueprintId }),
		onSuccess: () => {
			setConfirming(null);
			refreshAfterChange();
		},
	});
	const restore = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.restore({ blueprintId }),
		onSuccess: refreshAfterChange,
	});
	const deletePermanently = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.delete({ blueprintId }),
		onSuccess: () => {
			onBack();
			queryClient.removeQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			refreshAfterChange();
		},
	});

	const exportPackage = useMutation({
		mutationFn: (revisionId?: string) =>
			osApi.osWorkspaces.blueprints.export({ blueprintId, revisionId }),
		onSuccess: ({ export: portableExport }) => {
			downloadBlueprintPackage(
				portableExport,
				portableExport.blueprint.name,
				portableExport.revision.revision,
			);
		},
	});

	const back = <PageBack onClick={onBack}>All templates</PageBack>;
	const leading = (
		<IconFrame aria-hidden>
			<BlueprintIcon size={20} />
		</IconFrame>
	);
	if (detail.isPending || detail.isError) {
		return (
			<DetailLayout
				back={back}
				leading={leading}
				isPending={detail.isPending}
				error={
					detail.isError && (
						<LoadError
							title="The template is unavailable"
							error={detail.error}
							onRetry={detail.refetch}
							retrying={detail.isFetching}
						/>
					)
				}
			/>
		);
	}

	const { blueprint, currentRevision } = detail.data;

	const content = (
		<Surface
			data-slot="blueprint-detail"
			className="grid min-w-0 gap-4 px-4 py-4"
		>
			<div className="grid gap-2">
				<EditorLabel>Portable package</EditorLabel>
				<div className="flex flex-wrap items-center gap-2">
					<Button
						disabled={currentRevision === null || exportPackage.isPending}
						loading={exportPackage.isPending}
						onClick={() => exportPackage.mutate(currentRevision?.id)}
						size="sm"
						variant="outline"
					>
						<DownloadSimple size={14} />
						{exportPackage.isPending ? "Exporting…" : "Export package"}
					</Button>
					<Text as="span" role="label" tone="secondary">
						Executable design and typed dependency shapes only — never
						credentials, live data, chat, or private memory.
					</Text>
				</div>
				{currentRevision === null && (
					<Text as="span" role="label" tone="secondary">
						Record a definition revision before exporting.
					</Text>
				)}
				{exportPackage.isSuccess && (
					<span className="text-kumo-success type-tedix-label" role="status">
						Portable package downloaded.
					</span>
				)}
				{exportPackage.isError && (
					<Alert variant="destructive">
						<AlertTitle>Exporting the package failed</AlertTitle>
						<AlertDescription>
							{errorMessage(
								exportPackage.error,
								"Could not download the template package.",
							)}
						</AlertDescription>
					</Alert>
				)}
			</div>

			{revisions.isError && (
				<LoadError
					title="Template versions could not be loaded."
					error={revisions.error}
					onRetry={revisions.refetch}
					retrying={revisions.isFetching}
				/>
			)}
			{revisions.data && revisions.data.revisions.length > 0 && (
				<div className="grid gap-2" data-slot="blueprint-versions">
					<EditorLabel>Versions</EditorLabel>
					<ul className="grid gap-1">
						{revisions.data.revisions.map((row) => (
							<li
								key={row.id}
								className="flex flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle type-tedix-label"
							>
								<span className="text-kumo-default">
									Version {row.revision}
								</span>
								<span>
									· saved{" "}
									<time
										dateTime={row.createdAt}
										title={absoluteTime(row.createdAt)}
									>
										{relativeTime(row.createdAt)}
									</time>{" "}
									by {row.createdByKind}
								</span>
								{row.id === revisions.data.currentRevisionId && (
									<span>· current</span>
								)}
								{row.publishedAt && (
									<span>
										· published{" "}
										<time
											dateTime={row.publishedAt}
											title={absoluteTime(row.publishedAt)}
										>
											{relativeTime(row.publishedAt)}
										</time>
									</span>
								)}
								<Button
									size="sm"
									variant="outline"
									aria-label={`Export version ${row.revision}`}
									disabled={exportPackage.isPending}
									onClick={() => exportPackage.mutate(row.id)}
								>
									<DownloadSimple size={14} />
									Export
								</Button>
							</li>
						))}
					</ul>
				</div>
			)}

			{blueprint.status === "draft" ? (
				<DefinitionEditor
					key={currentRevision?.id ?? "unrevised"}
					blueprintId={blueprintId}
					currentRevision={currentRevision}
				/>
			) : currentRevision ? (
				<DefinitionSummary definition={currentRevision.definition} />
			) : null}

			{/* AUTHORITATIVE-ONLY. Publish stamps `publishedAt` and there is no
		    unpublish verb, so nothing here may render as published before the
		    server says so — the button stays busy and states the wait. */}
			{blueprint.status === "draft" && (
				<div
					className="flex flex-wrap items-center gap-2"
					data-pending={publish.isPending || undefined}
					aria-busy={publish.isPending || undefined}
				>
					<Button
						size="sm"
						loading={publish.isPending}
						disabled={currentRevision === null || publish.isPending}
						onClick={() => publish.mutate()}
					>
						{publish.isPending ? "Publishing…" : "Publish"}
					</Button>
					{publish.isPending && (
						<span className="text-kumo-subtle type-tedix-label" role="status">
							Waiting for the server to confirm the publish…
						</span>
					)}
					{currentRevision === null && (
						<Text as="span" role="label" tone="secondary">
							Record a definition revision before publishing.
						</Text>
					)}
				</div>
			)}
			{publish.isError && (
				<Alert variant="destructive">
					<AlertTitle>Publishing failed</AlertTitle>
					<AlertDescription>
						{errorMessage(publish.error, "Could not publish the template.")}
					</AlertDescription>
				</Alert>
			)}

			{blueprint.status === "published" && (
				<>
					<div className="grid gap-2">
						<EditorLabel>Gallery</EditorLabel>
						{/* Cross-org disclosure: `catalog` exposes this blueprint to every
					    authenticated tenant. Retractable, but the disclosure is not,
					    so the switch never moves before the server confirms. */}
						<div
							className="flex flex-wrap items-center gap-2"
							data-pending={setVisibility.isPending || undefined}
							aria-busy={setVisibility.isPending || undefined}
						>
							<Button
								size="sm"
								variant="outline"
								loading={setVisibility.isPending}
								disabled={setVisibility.isPending}
								onClick={() =>
									setVisibility.mutate(
										blueprint.visibility === "catalog" ? "org" : "catalog",
									)
								}
							>
								{setVisibility.isPending
									? "Saving…"
									: blueprint.visibility === "catalog"
										? "Remove from gallery"
										: "Publish to gallery"}
							</Button>
							<Text as="span" role="label" tone="secondary">
								{blueprint.visibility === "catalog"
									? "Listed in the cross-organization Explore gallery."
									: "Private to your organization."}
							</Text>
						</div>
						{setVisibility.isError && (
							<Alert variant="destructive">
								<AlertTitle>Updating gallery visibility failed</AlertTitle>
								<AlertDescription>
									{errorMessage(
										setVisibility.error,
										"Could not change who can see this template.",
									)}
								</AlertDescription>
							</Alert>
						)}
					</div>
					<div className="grid gap-2">
						<EditorLabel>Create workspace</EditorLabel>
						<InstantiateForm
							blueprintId={blueprintId}
							revisionId={currentRevision?.id}
							resourceRequirements={
								currentRevision?.definition.requirements?.resources
							}
							additions={
								currentRevision
									? blueprintAdditionsFromDefinition(currentRevision.definition)
									: undefined
							}
							request={(workspaceName, resourceBindings) =>
								osApi.osWorkspaces.blueprints.instantiate({
									blueprintId,
									workspaceName,
									...(resourceBindings.length > 0 ? { resourceBindings } : {}),
								})
							}
						/>
					</div>
					{currentRevision?.definition.provisioning && (
						<div className="grid gap-2">
							<EditorLabel>Apply setup</EditorLabel>
							<BlueprintProvisioningApply
								blueprintId={blueprintId}
								provisioning={currentRevision.definition.provisioning}
							/>
						</div>
					)}
				</>
			)}

			<div className="grid gap-2">
				<EditorLabel>Archive</EditorLabel>
				<div className="flex flex-wrap items-center gap-2">
					{blueprint.status === "archived" ? (
						<>
							<Button
								size="sm"
								variant="outline"
								loading={restore.isPending}
								disabled={restore.isPending}
								onClick={() => restore.mutate()}
							>
								{restore.isPending ? "Restoring…" : "Restore"}
							</Button>
							<Button
								size="sm"
								variant="destructive"
								onClick={() => {
									deletePermanently.reset();
									setConfirming("delete");
								}}
							>
								<Trash size={14} /> Delete permanently
							</Button>
						</>
					) : (
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								archive.reset();
								setConfirming("archive");
							}}
						>
							Archive
						</Button>
					)}
				</div>
				{restore.isError && (
					<Alert variant="destructive">
						<AlertTitle>Restoring failed</AlertTitle>
						<AlertDescription>
							{templateActionRefusal(restore.error, "restore")}
						</AlertDescription>
					</Alert>
				)}
			</div>
			<ConfirmDialog
				open={confirming === "archive"}
				onOpenChange={(open) => !open && setConfirming(null)}
				title="Archive this template?"
				description="It can no longer be used to create workspaces and leaves the gallery. Its versions are kept, and you can restore it later."
				confirmLabel="Archive"
				pendingLabel="Archiving…"
				retryLabel="Try again"
				isPending={archive.isPending}
				error={
					archive.isError
						? templateActionRefusal(archive.error, "archive")
						: undefined
				}
				onConfirm={() => archive.mutate()}
			/>
			<ConfirmDialog
				open={confirming === "delete"}
				onOpenChange={(open) => !open && setConfirming(null)}
				title="Delete this template permanently?"
				description="All of its versions are deleted and this cannot be undone. Workspaces already created from it keep their record of where they came from."
				confirmLabel="Delete permanently"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				isPending={deletePermanently.isPending}
				error={
					deletePermanently.isError
						? templateActionRefusal(deletePermanently.error, "delete")
						: undefined
				}
				onConfirm={() => deletePermanently.mutate()}
			/>
		</Surface>
	);

	return (
		<DetailLayout
			back={back}
			leading={leading}
			title={blueprint.name}
			description={blueprint.description}
			status={<BlueprintStatus blueprint={blueprint} />}
			meta={
				<>
					{blueprint.visibility === "catalog" && <li>In gallery</li>}
					<li>
						{currentRevision
							? `Version ${currentRevision.revision}`
							: "No version yet"}
					</li>
					<li>
						Created{" "}
						<time
							dateTime={blueprint.createdAt}
							title={absoluteTime(blueprint.createdAt)}
						>
							{relativeTime(blueprint.createdAt)}
						</time>
					</li>
					{currentRevision?.publishedAt && (
						<li>
							Published{" "}
							<time
								dateTime={currentRevision.publishedAt}
								title={absoluteTime(currentRevision.publishedAt)}
							>
								{relativeTime(currentRevision.publishedAt)}
							</time>
						</li>
					)}
				</>
			}
		>
			{content}
		</DetailLayout>
	);
}

// ---------------------------------------------------------------------------
// Explore gallery
// ---------------------------------------------------------------------------

function GalleryEmpty() {
	return (
		<ListEmpty
			icon={<BlueprintIcon size={20} />}
			title="The gallery is empty"
			description="No organization has published a template to the gallery yet. Publish one of your own templates to share it with every organization."
		/>
	);
}

/**
 * A small picture of the workspace this template makes: its name as the
 * window title and one tile per app it adds, in the order the template lists
 * them. Drawn from the listing itself, so it never shows a stale capture.
 */
export function GalleryPreview({ item }: { item: OsBlueprintGalleryItem }) {
	const more = item.gadgetCount - item.previewApps.length;
	return (
		<div
			className="blueprint-gallery-preview"
			role="group"
			aria-label={`Preview of a workspace made from ${item.name}`}
		>
			<span className="blueprint-gallery-preview-mark" aria-hidden="true">
				<BlueprintIcon size={16} />
			</span>
			<div className="blueprint-gallery-preview-window">
				<span className="blueprint-gallery-preview-title">{item.name}</span>
				{item.previewApps.length > 0 ? (
					<ul className="blueprint-gallery-preview-grid">
						{item.previewApps.map((app, index) => (
							// Index key: a template may not repeat an app name, but the
							// preview must not break on one that does.
							<li key={`${index}-${app.name}`} title={app.name}>
								<span aria-hidden="true">
									{app.name.trim().charAt(0).toUpperCase()}
								</span>
								<span>{app.name}</span>
							</li>
						))}
						{more > 0 ? (
							<li className="blueprint-gallery-preview-more">
								+{formatCount(more)} more
							</li>
						) : null}
					</ul>
				) : (
					<span className="blueprint-gallery-preview-empty">
						Starts empty. Add apps after you create it.
					</span>
				)}
			</div>
		</div>
	);
}

function GalleryCard({
	item,
	children,
}: {
	item: OsBlueprintGalleryItem;
	children?: ReactNode;
}) {
	useOsFormattingPreferences();
	return (
		<Surface render={<li />} className="blueprint-gallery-card overflow-hidden">
			<GalleryPreview item={item} />
			<div className="flex items-start gap-3 px-3 pt-3">
				<IconFrame aria-hidden size="sm">
					<BlueprintIcon size={16} />
				</IconFrame>
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<Text as="strong" role="body" tone="strong" weight="medium" truncate>
						{item.name}
					</Text>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="flex flex-wrap items-center gap-x-2 gap-y-1"
					>
						<span>by {item.organizationName}</span>
						<span>
							· {formatCount(item.gadgetCount)}{" "}
							{item.gadgetCount === 1 ? "app" : "apps"}
						</span>
						{item.publishedAt && (
							<span>
								· published{" "}
								<time
									dateTime={item.publishedAt}
									title={absoluteTime(item.publishedAt)}
								>
									{relativeTime(item.publishedAt)}
								</time>
							</span>
						)}
					</Text>
					{item.description && (
						<Text as="span" role="label" tone="secondary">
							{item.description}
						</Text>
					)}
					{item.featured && (
						<span>
							<Badge variant="outline">Featured</Badge>
						</span>
					)}
				</div>
			</div>
			<div className="grid min-w-0 gap-1 px-3 pt-2">
				<Text as="span" role="label" tone="secondary">
					Share link
				</Text>
				<ClipboardText
					text={blueprintShareUrl(
						typeof window === "undefined" ? "" : window.location.origin,
						item.id,
					)}
					className="w-full min-w-0"
				/>
			</div>
			{children ? <div className="px-3 pt-2 pb-3">{children}</div> : null}
		</Surface>
	);
}

// The gallery caps at 200 server-side; one honest page.

function galleryView(
	items: readonly OsBlueprintGalleryItem[],
	query: string,
	focusId: string | null,
): {
	featured: OsBlueprintGalleryItem[];
	visible: OsBlueprintGalleryItem[];
} {
	if (focusId) {
		return {
			featured: [],
			visible: items.filter((item) => item.id === focusId),
		};
	}
	const normalizedQuery = query.trim().toLocaleLowerCase();
	return {
		// The Featured strip is a browsing aid; a search shows matches only.
		featured: normalizedQuery ? [] : items.filter((item) => item.featured),
		visible: items.filter((item) =>
			[item.name, item.description ?? "", item.organizationName]
				.join(" ")
				.toLocaleLowerCase()
				.includes(normalizedQuery),
		),
	};
}

function GalleryInstallForm({ item }: { item: OsBlueprintGalleryItem }) {
	const queryClient = useQueryClient();
	const page = useQuery({
		...osQuery.osWorkspaces.blueprints.galleryPage.queryOptions({
			input: { blueprintId: item.id },
		}),
		retry: false,
	});
	const blueprint = page.data?.blueprint;
	return (
		<>
			{page.isError && (
				<LoadError
					title="Template setup details could not be loaded."
					error={page.error}
					onRetry={page.refetch}
					retrying={page.isFetching}
				/>
			)}
			<InstantiateForm
				additions={
					blueprint
						? {
								apps: blueprint.apps.map((app) => app.name),
								documents: blueprint.needs.outputs.map(
									(output) => output.title,
								),
								skills: blueprint.needs.skills.map((skill) => skill.slug),
							}
						: undefined
				}
				nameFieldLabel={`Workspace name for ${item.name}`}
				successNote="The template was copied into your organization."
				request={async (workspaceName) => {
					const result =
						await osApi.osWorkspaces.blueprints.instantiateFromGallery({
							blueprintId: item.id,
							workspaceName,
						});
					queryClient.invalidateQueries({
						queryKey: osQueryKeys.blueprints(),
					});
					return result;
				}}
			/>
		</>
	);
}

function GalleryFeaturedToggle({ item }: { item: OsBlueprintGalleryItem }) {
	const queryClient = useQueryClient();
	const setFeatured = useMutation({
		mutationFn: (featured: boolean) =>
			osApi.osWorkspaces.blueprints.setFeatured({
				blueprintId: item.id,
				featured,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() }),
	});
	return (
		<div className="grid gap-2">
			<Button
				size="sm"
				variant="outline"
				loading={setFeatured.isPending}
				disabled={setFeatured.isPending}
				onClick={() => setFeatured.mutate(!item.featured)}
			>
				{setFeatured.isPending
					? "Saving…"
					: item.featured
						? "Remove from Featured"
						: "Add to Featured"}
			</Button>
			{setFeatured.isError && (
				<Alert variant="destructive">
					<AlertTitle>Updating Featured failed</AlertTitle>
					<AlertDescription>
						{errorMessage(
							setFeatured.error,
							"Could not change whether this template is featured.",
						)}
					</AlertDescription>
				</Alert>
			)}
		</div>
	);
}

function GalleryExplore({
	focusId,
	onClearFocus,
}: {
	focusId: string | null;
	onClearFocus: () => void;
}) {
	useOsFormattingPreferences();
	const [query, setQuery] = useState("");
	const gallery = useQuery({
		...blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT),
		retry: false,
	});
	const { featured, visible: visibleItems } = galleryView(
		gallery.data?.items ?? [],
		query,
		focusId,
	);
	const operationalContext = useOsOperationalContext();
	// Featured is platform curation; the API enforces the same permission.
	const canFeature =
		operationalContext.data?.authority.permissions.includes("platform:admin") ??
		false;
	const renderCard = (item: OsBlueprintGalleryItem) => (
		<GalleryCard key={item.id} item={item}>
			<div className="grid gap-2">
				{canFeature && <GalleryFeaturedToggle item={item} />}
				<GalleryInstallForm item={item} />
			</div>
		</GalleryCard>
	);

	return (
		<PageSection aria-labelledby="blueprint-gallery-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="blueprint-gallery-title">
						Published templates
					</SectionTitle>
					<SectionDescription>
						Workspace setups shared by your organization and trusted publishers.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{focusId && gallery.data && (
				<Alert>
					<AlertTitle>
						{visibleItems.length > 0
							? "Pick a name to install this template"
							: "This template is no longer in the gallery"}
					</AlertTitle>
					<AlertDescription>
						<Button variant="outline" size="sm" onClick={onClearFocus}>
							Show all templates
						</Button>
					</AlertDescription>
				</Alert>
			)}
			{featured.length > 0 && (
				<section
					aria-labelledby="blueprint-featured-title"
					className="grid gap-2"
				>
					<SectionTitle id="blueprint-featured-title">Featured</SectionTitle>
					<ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
						{featured.map(renderCard)}
					</ul>
				</section>
			)}
			{!focusId && (
				<PageToolbar aria-label="Template gallery controls" appearance="inline">
					<SearchInput
						aria-label="Search template gallery"
						containerClassName="w-full sm:w-64 sm:shrink-0"
						onChange={(event) => setQuery(event.target.value)}
						placeholder="Search templates"
						value={query}
					/>
					{gallery.data && (
						<Text
							role="label"
							tone="secondary"
							className="shrink-0"
							aria-live="polite"
						>
							{formatCount(visibleItems.length)} of{" "}
							{formatCount(gallery.data.items.length)} loaded templates
						</Text>
					)}
				</PageToolbar>
			)}
			<ListState
				query={gallery}
				label="the gallery"
				isEmpty={
					gallery.data?.items.length === 0 ||
					(!focusId && visibleItems.length === 0)
				}
				empty={
					gallery.data?.items.length === 0 ? (
						<GalleryEmpty />
					) : (
						<ListEmpty
							title="No matching templates"
							description={`No templates match “${query.trim()}”. Try another name, or clear the search.`}
						/>
					)
				}
			>
				{visibleItems.length > 0 && (
					<ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
						{visibleItems.map(renderCard)}
					</ul>
				)}
			</ListState>
		</PageSection>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

// The list caps at 200 server-side; 100 keeps one page honest and `truncated`
// tells us when more exist.

type BlueprintsTab = "mine" | "explore";

const BLUEPRINT_TABS = [
	{ value: "mine", label: "My templates" },
	{ value: "explore", label: "Explore" },
] as const;

const importBlueprintSchema = z.object({
	file: z.custom<File>((value) => value instanceof File, {
		message: "Choose a portable Template package.",
	}),
	name: z.string().trim().max(120),
});

function BlueprintImportForm({
	onImported,
	onCancel,
}: {
	onImported: (blueprint: OsBlueprintWithVisibility) => void;
	onCancel: () => void;
}) {
	const queryClient = useQueryClient();

	const importPackage = useMutation({
		mutationFn: async (value: z.output<typeof importBlueprintSchema>) => {
			let submitted: unknown;
			try {
				submitted = JSON.parse(await readBlueprintPackageFile(value.file));
			} catch {
				throw new Error("The selected package is not valid JSON.");
			}
			const parsed = OsBlueprintExportSchema.safeParse(submitted);
			if (!parsed.success) {
				throw new Error(
					"The selected file is not a valid Tedix Template package.",
				);
			}
			return osApi.osWorkspaces.blueprints.import({
				export: parsed.data,
				...(value.name ? { name: value.name } : {}),
			});
		},
		onSuccess: ({ blueprint }) => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			onImported(blueprint);
		},
	});
	const form = useZodForm({
		schema: importBlueprintSchema,
		defaultValues: { file: null as unknown as File, name: "" },
		validateOn: "submit",
		onSubmit: ({ value }) => {
			importPackage.mutate(value);
		},
	});
	const file = useStore(form.store, (state) => state.values.file);

	const importError = importPackage.isError
		? isConflictError(importPackage.error)
			? "A Template with that name already exists. Enter a different imported name."
			: errorMessage(
					importPackage.error,
					"Could not import the template package.",
				)
		: null;

	return (
		<Surface
			render={<form />}
			className="grid gap-3 p-4"
			onSubmit={(event) => {
				event.preventDefault();
				event.stopPropagation();
				void form.handleSubmit();
			}}
		>
			<EditorLabel>Import portable package</EditorLabel>
			<Text role="label" tone="secondary" className="m-0">
				Tedix checks the file before saving a private draft. Check the setup to
				see whether its apps and connections are available to your team.
			</Text>
			<FormField form={form} name="file" label="Portable Template package">
				{(field, meta) => (
					<Input
						accept="application/json,.json,.tedix-blueprint.json"
						aria-describedby={meta.errorId ?? meta.descriptionId}
						aria-label="Portable Template package"
						aria-invalid={meta.invalid}
						id={meta.id}
						onBlur={field.handleBlur}
						onChange={(event) => {
							field.handleChange(
								event.currentTarget.files?.[0] ?? (null as unknown as File),
							);
							importPackage.reset();
						}}
						type="file"
					/>
				)}
			</FormField>
			<FormField
				form={form}
				name="name"
				label="Imported Template name"
				optional
			>
				{(field, meta) => (
					<FormInput
						field={field}
						{...meta}
						aria-label="Imported Template name"
						maxLength={120}
						placeholder="Optional name override"
					/>
				)}
			</FormField>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					disabled={!file || importPackage.isPending}
					loading={importPackage.isPending}
					type="submit"
					size="sm"
				>
					<UploadSimple size={14} />
					{importPackage.isPending ? "Importing…" : "Import package"}
				</Button>
				<Button onClick={onCancel} size="sm" variant="ghost">
					Cancel
				</Button>
			</div>
			{importError && (
				<Alert variant="destructive">
					<AlertTitle>Importing the package failed</AlertTitle>
					<AlertDescription>{importError}</AlertDescription>
				</Alert>
			)}
		</Surface>
	);
}

export function BlueprintsPage({
	install,
	initialView,
}: { install?: string; initialView?: "explore" } = {}) {
	useOsFormattingPreferences();
	const surface = getOsSurface("blueprints");
	// A shared landing page opens Explore on the template to install.
	const [focusId, setFocusId] = useState<string | null>(install ?? null);
	const [tab, setTab] = useState<BlueprintsTab>(
		install || initialView === "explore" ? "explore" : "mine",
	);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [showCreate, setShowCreate] = useState(false);
	const [showImport, setShowImport] = useState(false);
	const [query, setQuery] = useState("");
	const [showArchived, setShowArchived] = useState(false);
	const [visibleLimit, setVisibleLimit] = useState(
		BLUEPRINTS_VISIBLE_PAGE_SIZE,
	);
	const blueprints = useQuery({
		...blueprintListQueryOptions(BLUEPRINTS_LIST_LIMIT),
		enabled: tab === "mine",
		retry: false,
	});

	const normalizedQuery = query.trim().toLocaleLowerCase();
	const archivedCount = (blueprints.data?.items ?? []).filter(
		(blueprint) => blueprint.status === "archived",
	).length;
	// Archived templates stay out of the way until someone asks for them.
	const listedItems = (blueprints.data?.items ?? []).filter(
		(blueprint) => showArchived || blueprint.status !== "archived",
	);
	const visibleItems = listedItems.filter((blueprint) =>
		[blueprint.name, blueprint.description ?? "", blueprint.status]
			.join(" ")
			.toLocaleLowerCase()
			.includes(normalizedQuery),
	);
	const displayedItems = visibleItems.slice(0, visibleLimit);
	const changeQuery = (value: string) => {
		setVisibleLimit(BLUEPRINTS_VISIBLE_PAGE_SIZE);
		setQuery(value);
	};

	if (tab === "mine" && selectedId) {
		return (
			<BlueprintDetail
				key={selectedId}
				blueprintId={selectedId}
				onBack={() => setSelectedId(null)}
			/>
		);
	}

	const tabs = (
		<SegmentedControl
			ariaLabel="Template views"
			className="w-full sm:w-fit"
			value={tab}
			onValueChange={setTab}
			options={BLUEPRINT_TABS}
			compact
		/>
	);

	return (
		<PageShell
			width="bleed"
			title={surface.label}
			description={surface.description}
			tabs={tabs}
		>
			{tab === "explore" ? (
				<GalleryExplore
					focusId={focusId}
					onClearFocus={() => setFocusId(null)}
				/>
			) : (
				<ListLayout
					toolbarProps={{ "aria-label": "Template library controls" }}
					toolbar={
						<>
							<div className="flex flex-wrap items-center gap-3">
								<SearchInput
									aria-label="Search templates"
									containerClassName="w-full sm:w-64 sm:shrink-0"
									onChange={(event) => changeQuery(event.target.value)}
									placeholder="Search templates"
									value={query}
								/>
								{archivedCount > 0 && (
									<Switch
										size="sm"
										label={`Show archived (${formatCount(archivedCount)})`}
										checked={showArchived}
										onCheckedChange={(checked) => {
											setVisibleLimit(BLUEPRINTS_VISIBLE_PAGE_SIZE);
											setShowArchived(checked);
										}}
									/>
								)}
							</div>
							<div className="flex flex-wrap items-center gap-2">
								<Button
									onClick={() => {
										setShowImport((current) => !current);
										setShowCreate(false);
									}}
									variant="outline"
								>
									<UploadSimple size={14} /> Import package
								</Button>
								<Button
									onClick={() => {
										setShowCreate((current) => !current);
										setShowImport(false);
									}}
								>
									<Plus size={14} /> New template
								</Button>
							</div>
						</>
					}
				>
					{showCreate && (
						<CreateBlueprintForm
							onCreated={(blueprint) => {
								setShowCreate(false);
								setSelectedId(blueprint.id);
							}}
							onCancel={() => setShowCreate(false)}
						/>
					)}
					{showImport && (
						<BlueprintImportForm
							onImported={(blueprint) => {
								setShowImport(false);
								setSelectedId(blueprint.id);
							}}
							onCancel={() => setShowImport(false)}
						/>
					)}
					{blueprints.data && (
						<Text
							role="label"
							tone="secondary"
							className="shrink-0"
							aria-live="polite"
						>
							Showing {formatCount(displayedItems.length)} of{" "}
							{formatCount(visibleItems.length)}{" "}
							{query.trim() ? "matching templates" : "templates"}
						</Text>
					)}
					<ListState
						query={blueprints}
						label="templates"
						isEmpty={visibleItems.length === 0}
						empty={
							blueprints.data?.items.length === 0 ? (
								<BlueprintsEmpty />
							) : listedItems.length === 0 ? (
								<ListEmpty
									title="Every template here is archived"
									description="Turn on Show archived to see them."
								/>
							) : (
								<ListEmpty
									title="No matching templates"
									description={`No templates match “${query.trim()}”. Try another name, or clear the search.`}
								/>
							)
						}
					>
						<BlueprintTable items={displayedItems} onSelect={setSelectedId} />
						{displayedItems.length < visibleItems.length && (
							<div className="flex justify-end">
								<Button
									className="w-full sm:w-auto"
									onClick={() =>
										setVisibleLimit(
											(limit) => limit + BLUEPRINTS_VISIBLE_PAGE_SIZE,
										)
									}
									variant="outline"
								>
									Show more
								</Button>
							</div>
						)}
						{blueprints.data?.truncated && (
							<Text role="body" tone="secondary" className="m-0">
								Showing the first{" "}
								{formatCount(blueprints.data?.items.length ?? 0)} templates —
								more exist beyond this page.
							</Text>
						)}
					</ListState>
				</ListLayout>
			)}
		</PageShell>
	);
}
