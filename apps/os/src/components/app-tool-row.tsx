import { Fragment, useId, useState } from "react";
import type { QueryKey } from "@tanstack/react-query";
import {
	ArrowDown,
	ArrowUp,
	CaretDown,
	CaretRight,
	TrashSimple,
} from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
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
						{hasOutput ? "Has an output schema." : "No output schema."}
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
				<TableCell className="whitespace-normal">
					<div className="flex min-w-0 items-center gap-3">
						<div className="min-w-0 flex-1">
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<button
									type="button"
									className="inline-flex shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
									aria-expanded={expanded}
									aria-controls={expanded ? detailId : undefined}
									aria-label={`${expanded ? "Hide" : "Show"} details for ${tool.title}`}
									onClick={() => setExpanded((open) => !open)}
								>
									<Caret size={14} aria-hidden="true" />
								</button>
								<Text
									as="span"
									role="body"
									weight="medium"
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
								{tool.requiredScopes?.length === 0 && (
									<Badge variant="outline">No scope required</Badge>
								)}
							</div>
							{tool.description && (
								<Text
									as="p"
									role="label"
									tone="secondary"
									className="mt-0.5 mb-0 line-clamp-1"
								>
									{tool.description}
								</Text>
							)}
							<ToolSafetyBadges tool={tool} />
						</div>
					</div>
				</TableCell>
				<TableCell className="w-32 text-right">
					<ToolSafetyDialog tool={tool} appId={appId} canManage={canManage} />
				</TableCell>
				<TableCell className="w-32 text-right">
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
