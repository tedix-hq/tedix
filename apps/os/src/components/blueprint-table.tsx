import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { Button } from "@/components/kumo/button";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Text } from "@/components/kumo/text";
import { ListEmpty } from "@/components/list-state";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { absoluteTime, relativeTime } from "@/lib/time";
import { BlueprintStatus } from "./blueprint-detail";

function revisionIndicator(currentRevisionId: string | null): string {
	return currentRevisionId ? "Version saved" : "No version yet";
}

const BlueprintIcon = SURFACE_ICONS.blueprints;

export function BlueprintsEmpty() {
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

export function BlueprintTable({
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
