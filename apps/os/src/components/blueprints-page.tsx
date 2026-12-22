import { Plus, UploadSimple } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { getOsSurface } from "@/lib/os-surfaces";
import {
	BLUEPRINTS_LIST_LIMIT,
	blueprintListQueryOptions,
} from "@/lib/query-options/workspaces";
import { CreateBlueprintForm } from "./blueprint-create-form";
import { BlueprintDetail } from "./blueprint-detail";
import { GalleryExplore } from "./blueprint-gallery";
import { BlueprintImportForm } from "./blueprint-import-form";
import { BlueprintTable, BlueprintsEmpty } from "./blueprint-table";

/** Initial owned-library window; expands in the same calm rhythm as Apps. */
const BLUEPRINTS_VISIBLE_PAGE_SIZE = 15;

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
