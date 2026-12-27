import { Fragment, useId, useState } from "react";
import type { QueryKey } from "@tanstack/react-query";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	ArrowDown,
	ArrowSquareOut,
	ArrowUp,
	CaretDown,
	CaretRight,
	Eye,
	EyeSlash,
	TrashSimple,
	Wrench,
} from "@phosphor-icons/react";
import {
	buildWidgetPreviewUrl,
	DEFAULT_WIDGET_ORIGIN,
	isWidgetTool,
	WidgetFrameBoundary,
	WidgetHostOnlyPanel,
	WidgetPreviewFrame,
	widgetResourceUri,
} from "@/components/app-widget-preview";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { IconFrame } from "@/components/kumo/icon-frame";
import { WidgetFrame } from "@/components/widget-frame";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { TableCell, TableRow } from "@/components/kumo/table";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { ToolSafetyDialog } from "./app-tool-safety-dialog";
import {
	SYNCED_TOOL_DELETE_REASON,
	describeInputField,
	inputFields,
	isToolDeletable,
	schemaFreshness,
	scopeHint,
} from "./app-tool-schema";
import {
	useDeleteToolMutation,
	useToggleToolMutation,
} from "./app-tools-hooks";
import type { ReviewInputSchema, ToolRowData } from "./app-tools-shared";

const WRITE_CAPABILITY_LABELS = {
	read: "Reads only",
	write: "Can change data",
	destructive: "Can delete data",
} as const;

function ToolSafetyBadges({ tool }: { tool: ToolRowData }) {
	const declared = tool.writeCapability
		? WRITE_CAPABILITY_LABELS[tool.writeCapability]
		: null;
	return (
		<>
			{declared ? (
				<Badge
					variant={tool.writeCapability === "read" ? "outline" : "secondary"}
				>
					{declared}
				</Badge>
			) : (
				<Badge
					variant="secondary"
					title="Nobody has declared what this tool does, so approval gates treat it as able to change data."
				>
					Not declared: treated as can change data
				</Badge>
			)}
			{tool.actionType && (
				<Badge variant="outline" title="Declared action type">
					{tool.actionType}
				</Badge>
			)}
			{tool.sensitiveData && (
				<Badge variant="outline">Reads sensitive data</Badge>
			)}
			{tool.publicEgress && (
				<Badge variant="outline">Sends data to the public internet</Badge>
			)}
		</>
	);
}

/** Fields listed per tool before the rest are summarised; schemas can be huge. */
const MAX_DETAIL_FIELDS = 50;

function ToolDetail({ tool, id }: { tool: ToolRowData; id: string }) {
	const fields = [...inputFields(tool.inputSchema as ReviewInputSchema)];
	const shown = fields.slice(0, MAX_DETAIL_FIELDS);
	const hasOutput = tool.outputSchema != null;
	return (
		<TableRow>
			<TableCell colSpan={3} className="whitespace-normal bg-kumo-recessed">
				<div id={id} role="region" aria-label={`${tool.title} details`}>
					<Text as="p" role="label" weight="medium" className="mb-1 mt-0">
						Input fields
					</Text>
					{fields.length === 0 ? (
						<Text as="p" role="label" tone="secondary" className="m-0">
							This tool takes no input fields.
						</Text>
					) : (
						<ul className="m-0 list-none space-y-1 p-0">
							{shown.map(([name, { field, required }]) => (
								<li key={name} className="break-words">
									<code>{name}</code>
									{": "}
									{describeInputField(field, required)}
								</li>
							))}
							{fields.length > shown.length && (
								<li>and {fields.length - shown.length} more fields</li>
							)}
						</ul>
					)}
					<Text as="p" role="label" tone="secondary" className="mb-0 mt-2">
						{hasOutput
							? "Describes what it returns."
							: "Doesn't describe what it returns."}
					</Text>
					<Text as="p" role="label" tone="secondary" className="mb-0 mt-1">
						Schema source:{" "}
						{tool.schemaSource
							? `${tool.schemaSource}${tool.schemaSourceRef ? ` (${tool.schemaSourceRef})` : ""}`
							: "not recorded"}
						{" · "}
						{schemaFreshness(tool.schemaSyncedAt)}
					</Text>
				</div>
			</TableCell>
		</TableRow>
	);
}

export function ToolRow({
	tool,
	appId,
	canManage,
	listKey,
	reorder,
}: {
	tool: ToolRowData;
	appId: string;
	canManage: boolean;
	listKey: QueryKey;
	/** Absent when the list cannot be reordered (search or more than one page). */
	reorder?: {
		canMoveUp: boolean;
		canMoveDown: boolean;
		pending: boolean;
		onMove: (direction: -1 | 1) => void;
	};
}) {
	const [expanded, setExpanded] = useState(false);
	const detailId = useId();
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const isEnabled = tool.enabled !== false;
	const deletable = isToolDeletable(tool);
	const toggleMutation = useToggleToolMutation(appId, tool, listKey);
	const deleteMutation = useDeleteToolMutation(appId, tool, listKey, () =>
		setConfirmingDelete(false),
	);

	const Caret = expanded ? CaretDown : CaretRight;
	return (
		<Fragment>
			<TableRow>
				<TableCell className="min-w-64 whitespace-normal">
					<div className="flex min-w-0 items-start gap-2">
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							className="shrink-0"
							aria-expanded={expanded}
							aria-controls={expanded ? detailId : undefined}
							aria-label={`${expanded ? "Hide" : "Show"} details for ${tool.title}`}
							onClick={() => setExpanded((open) => !open)}
						>
							<Caret size={14} aria-hidden="true" />
						</Button>
						<div className="grid min-w-0 flex-1 gap-1">
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<Text
									as="span"
									role="body"
									className="min-w-0 max-w-full truncate"
								>
									{tool.title}
								</Text>
								{tool.toolTypeId && (
									<Badge variant="outline" className="max-w-full truncate">
										{tool.toolTypeId}
									</Badge>
								)}
								{tool.visibility === "private" && (
									<Badge variant="secondary">Private</Badge>
								)}
								{tool.widgetRoute && <Badge variant="outline">Widget</Badge>}
								{(tool.requiredScopes ?? []).map((scope) => (
									<Badge
										key={scope}
										title={scopeHint(scope)}
										variant={
											scope === "platform:admin" ? "secondary" : "outline"
										}
									>
										{scope}
									</Badge>
								))}
								{!tool.scopeMappingMissing &&
									tool.requiredScopes?.length === 0 && (
										<Badge variant="outline">No permission required</Badge>
									)}
							</div>
							{tool.scopeMappingMissing && (
								<Text as="p" role="label" tone="warning" className="m-0">
									Agents can’t call this tool through this app until an
									administrator sets its required permissions.
								</Text>
							)}
							{tool.description && (
								<Text
									as="p"
									role="label"
									tone="secondary"
									className="m-0 line-clamp-1"
								>
									{tool.description}
								</Text>
							)}
							<div className="flex min-w-0 flex-wrap items-center gap-1.5">
								<ToolSafetyBadges tool={tool} />
							</div>
						</div>
					</div>
				</TableCell>
				<TableCell className="text-right max-sm:justify-end! sm:w-32">
					<ToolSafetyDialog tool={tool} appId={appId} canManage={canManage} />
				</TableCell>
				<TableCell className="text-right max-sm:justify-end! sm:w-32">
					<div className="flex items-center justify-end gap-2">
						{reorder && (
							<>
								<Button
									type="button"
									variant="outline"
									size="icon-sm"
									aria-label={`Move ${tool.title} up`}
									disabled={!canManage || !reorder.canMoveUp || reorder.pending}
									icon={<ArrowUp size={14} />}
									onClick={() => reorder.onMove(-1)}
								/>
								<Button
									type="button"
									variant="outline"
									size="icon-sm"
									aria-label={`Move ${tool.title} down`}
									disabled={
										!canManage || !reorder.canMoveDown || reorder.pending
									}
									icon={<ArrowDown size={14} />}
									onClick={() => reorder.onMove(1)}
								/>
							</>
						)}
						<Button
							type="button"
							variant="outline"
							size="icon-sm"
							aria-label={`Delete ${tool.title}`}
							title={
								!canManage
									? APPS_MANAGE_DENIED_REASON
									: deletable
										? undefined
										: SYNCED_TOOL_DELETE_REASON
							}
							disabled={!canManage || !deletable}
							icon={<TrashSimple size={14} />}
							onClick={() => setConfirmingDelete(true)}
						/>
						<Switch
							className="shrink-0"
							aria-label={`${isEnabled ? "Disable" : "Enable"} ${tool.title}`}
							checked={isEnabled}
							onCheckedChange={(checked) => toggleMutation.mutate(checked)}
							disabled={!canManage || toggleMutation.isPending}
							title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						/>
					</div>
					<ConfirmDialog
						open={confirmingDelete}
						onOpenChange={(open) => {
							setConfirmingDelete(open);
							if (!open) deleteMutation.reset();
						}}
						title={`Delete ${tool.title}?`}
						description="Agents and apps can no longer call this tool. This cannot be undone."
						confirmLabel="Delete tool"
						pendingLabel="Deleting…"
						retryLabel="Try again"
						destructive
						isPending={deleteMutation.isPending}
						error={deleteMutation.error}
						onConfirm={() => deleteMutation.mutate()}
					/>
				</TableCell>
			</TableRow>
			{expanded && <ToolDetail tool={tool} id={detailId} />}
		</Fragment>
	);
}

export interface ToolChipSpec {
	label: string;
	/** Plain-language explanation shown as the badge's tooltip. */
	description: string;
	tone: "read" | "write" | "destructive" | "neutral";
}

const READ_CHIP: ToolChipSpec = {
	label: "Read",
	description: "Only reads data and does not change anything.",
	tone: "read",
};
const WRITE_CHIP: ToolChipSpec = {
	label: "Write",
	description: "Can create or update data.",
	tone: "write",
};
const DESTRUCTIVE_CHIP: ToolChipSpec = {
	label: "Destructive",
	description: "Can delete or overwrite data.",
	tone: "destructive",
};

/**
 * read/write/destructive chips derived from MCP tool annotations. Chips are
 * evidence-based: absent hints render nothing rather than guessed defaults.
 */
function toolAnnotationChips(
	annotations: ToolAnnotations | null,
): ToolChipSpec[] {
	if (!annotations) return [];
	const chips: ToolChipSpec[] = [];
	if (annotations.readOnlyHint === true) {
		chips.push(READ_CHIP);
	} else if (annotations.readOnlyHint === false) {
		chips.push(
			annotations.destructiveHint === true ? DESTRUCTIVE_CHIP : WRITE_CHIP,
		);
	} else if (annotations.destructiveHint === true) {
		chips.push(DESTRUCTIVE_CHIP);
	}
	if (annotations.idempotentHint === true) {
		chips.push({
			label: "Safe to repeat",
			description: "Running it again with the same input has no extra effect.",
			tone: "neutral",
		});
	}
	if (annotations.openWorldHint === true) {
		chips.push({
			label: "Reaches outside services",
			description: "Can contact services or websites outside Tedix.",
			tone: "neutral",
		});
	}
	return chips;
}

function toolChips(tool: AppTool): ToolChipSpec[] {
	const chips = toolAnnotationChips(tool.annotations);
	if (tool.authRequired) {
		chips.push({
			label: "Needs sign-in",
			description: "You must connect an account before this tool can run.",
			tone: "neutral",
		});
	}
	if (isWidgetTool(tool)) {
		chips.push({
			label: "Widget",
			description: "Shows an interactive view alongside its result.",
			tone: "neutral",
		});
	}
	if (tool.enabled === false) {
		chips.push({
			label: "Disabled",
			description: "Turned off for this app, so agents cannot use it.",
			tone: "neutral",
		});
	}
	return chips;
}

export function sortTools(tools: AppTool[]): AppTool[] {
	return [...tools].sort((a, b) => {
		const orderA = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
		const orderB = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
		if (orderA !== orderB) return orderA - orderB;
		return a.toolId.localeCompare(b.toolId);
	});
}

const APP_OVERVIEW_TOOL_PREVIEW_LIMIT = 5;

/** Take a bounded preview after canonical sorting; Tools owns the full inventory. */
export function appOverviewToolPreview(tools: AppTool[]): AppTool[] {
	return tools.slice(0, APP_OVERVIEW_TOOL_PREVIEW_LIMIT);
}

/**
 * Annotation-chip tones as tinted Kumo Badge variants: read is informational,
 * write warns, destructive is danger, and evidence-free hints stay outlined.
 */
const TOOL_CHIP_VARIANTS: Record<ToolChipSpec["tone"], BadgeVariant> = {
	read: "info",
	write: "warning",
	destructive: "error",
	neutral: "outline",
};

function ToolChip({ chip }: { chip: ToolChipSpec }) {
	return (
		<Badge
			variant={TOOL_CHIP_VARIANTS[chip.tone]}
			data-tone={chip.tone}
			title={chip.description}
		>
			{chip.label}
		</Badge>
	);
}

export function AppToolRow({
	tool,
	appSlug,
	widgetHostOrigin = DEFAULT_WIDGET_ORIGIN,
	defaultPreviewOpen = false,
	showDescription = true,
}: {
	tool: AppTool;
	appSlug: string;
	widgetHostOrigin?: string;
	/** Keep inventory rows descriptive; bounded overview previews stay scannable. */
	showDescription?: boolean;
	/**
	 * Initial expansion state. Rows stay collapsed by default; static test
	 * renders cannot click the toggle, so tests open the row through this.
	 */
	defaultPreviewOpen?: boolean;
}) {
	const [previewOpen, setPreviewOpen] = useState(defaultPreviewOpen);
	const widget = isWidgetTool(tool);
	const resourceUri = widget ? widgetResourceUri(appSlug, tool) : null;
	const previewUrl = widget
		? buildWidgetPreviewUrl(widgetHostOrigin, appSlug, tool)
		: null;
	const chips = toolChips(tool);
	return (
		<li className="flex flex-col gap-2.5 px-4 py-3 hover:bg-kumo-tint">
			<div className="flex items-start gap-3">
				<IconFrame>
					<Wrench size={18} />
				</IconFrame>
				<span className="grid min-w-0 flex-1 gap-1">
					<Text as="span" role="body" tone="default" className="truncate">
						{tool.toolId}
					</Text>
					{tool.title && tool.title !== tool.toolId && (
						<Text as="span" role="label" tone="secondary">
							{tool.title}
						</Text>
					)}
					{showDescription && tool.description && (
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="hidden tracking-[-0.1px] sm:line-clamp-2"
						>
							{tool.description}
						</Text>
					)}
					{chips.length > 0 && (
						<span className="mt-0.5 flex flex-wrap items-center gap-1.5">
							{chips.map((chip) => (
								<ToolChip key={chip.label} chip={chip} />
							))}
						</span>
					)}
				</span>
				{widget && (
					<Button
						variant="outline"
						size="sm"
						className="ml-auto shrink-0"
						aria-expanded={previewOpen}
						onClick={() => setPreviewOpen((open) => !open)}
						icon={previewOpen ? <EyeSlash size={14} /> : <Eye size={14} />}
					>
						{previewOpen ? "Hide preview" : "Preview"}
					</Button>
				)}
			</div>
			{widget && previewOpen && resourceUri && (
				<div className="grid gap-2">
					{/*
					 * Primary path: the LIVE session-gated MCP Apps mount. WidgetFrame
					 * owns resources/read via /api/widgets/resource, the sandbox-proxy
					 * bridge, and /api/widgets/mcp proxying. If its renderer throws,
					 * containment degrades this row to the anonymous preview iframe when
					 * the spec is URL-embeddable, else the honest host-only panel.
					 */}
					<WidgetFrameBoundary
						fallback={
							previewUrl ? (
								<WidgetPreviewFrame
									url={previewUrl}
									title={`${tool.toolId} anonymous widget preview`}
								/>
							) : (
								<WidgetHostOnlyPanel resourceUri={resourceUri} />
							)
						}
					>
						<WidgetFrame
							appSlug={appSlug}
							resourceUri={resourceUri}
							title={`${tool.toolId} widget`}
						/>
					</WidgetFrameBoundary>
					{previewUrl && (
						<Button
							variant="link"
							size="xs"
							className="w-fit"
							icon={<ArrowSquareOut size={13} />}
							render={
								<a
									href={previewUrl}
									target="_blank"
									rel="noreferrer noopener"
								/>
							}
						>
							Open anonymous preview
						</Button>
					)}
				</div>
			)}
		</li>
	);
}
