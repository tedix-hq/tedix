import { Plus, UploadSimple } from "@phosphor-icons/react";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getOsSurface } from "@/lib/os-surfaces";
import { useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { errorMessage } from "@/lib/orpc-error";
import { IconFrame } from "@/components/kumo/icon-frame";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import {
	BLUEPRINTS_LIST_LIMIT,
	blueprintListQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsFormattingPreferences, formatCount } from "@/lib/format";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { absoluteTime, relativeTime } from "@/lib/time";
import { EditorLabel } from "./blueprint-definition-editor";
import { BlueprintStatus, BlueprintDetail } from "./blueprint-detail";
import { GalleryExplore } from "./blueprint-gallery";
import { BlueprintImportForm } from "./blueprint-import-form";

/** Initial owned-library window; expands in the same calm rhythm as Apps. */
const BLUEPRINTS_VISIBLE_PAGE_SIZE = 15;

function revisionIndicator(currentRevisionId: string | null): string {
	return currentRevisionId ? "Version saved" : "No version yet";
}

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
			className="w-auto min-w-0 max-w-full justify-start gap-3 text-left"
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

// The list caps at 200 server-side; 100 keeps one page honest and `truncated`
// tells us when more exist.

type BlueprintsTab = "mine" | "explore";

const BLUEPRINT_TABS = [
	{ value: "mine", label: "My templates" },
	{ value: "explore", label: "Explore" },
] as const;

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
