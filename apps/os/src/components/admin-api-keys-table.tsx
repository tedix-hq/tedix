/**
 * Admin › API keys list rows: the per-row actions menu, cell renderers, the
 * narrow-screen row and the desktop table columns.
 */

import { useOsFormattingPreferences } from "@/lib/format";
import type { ApiKey } from "@tedix/api-contract/schemas/organization-api-keys";
import {
	ArrowsClockwise,
	DotsThree,
	Key,
	ShieldWarning,
	Trash,
} from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import type { TableColumn } from "@/components/kumo/data-table";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import {
	API_KEY_ENVIRONMENT_LABELS,
	apiKeyStatusVariant,
	type KeyAction,
	keyTimestampLabel,
	scopesSummary,
} from "@/components/admin-api-keys-model";

function ApiKeyActionsMenu({
	apiKey,
	onAction,
}: {
	apiKey: ApiKey;
	onAction: (action: KeyAction) => void;
}) {
	const status = apiKey.status ?? "active";
	const { id, name } = apiKey;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label={`API key actions for ${name}`}
						size="icon-sm"
						variant="ghost"
					/>
				}
			>
				<DotsThree className="size-4" weight="bold" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{status === "active" ? (
					<>
						<DropdownMenuItem
							onClick={() => onAction({ type: "rotate", id, name })}
						>
							<ArrowsClockwise className="size-3.5" />
							Rotate
						</DropdownMenuItem>
						<DropdownMenuItem
							onClick={() => onAction({ type: "revoke", id, name })}
							variant="destructive"
						>
							<ShieldWarning className="size-3.5" />
							Revoke
						</DropdownMenuItem>
					</>
				) : null}
				<DropdownMenuItem
					onClick={() => onAction({ type: "delete", id, name })}
					variant="destructive"
				>
					<Trash className="size-3.5" />
					Delete
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function ApiKeyNameCell({
	apiKey,
	compact = false,
}: {
	apiKey: ApiKey;
	compact?: boolean;
}) {
	return (
		<div className="flex min-w-0 items-center gap-2">
			<Key className="size-3.5 shrink-0 text-kumo-subtle" />
			<Text
				as={compact ? "strong" : "span"}
				weight="medium"
				className="wrap-anywhere"
				title={compact ? apiKey.name : undefined}
			>
				{apiKey.name}
			</Text>
		</div>
	);
}
function ApiKeyPreviewCell({ apiKey }: { apiKey: ApiKey }) {
	return (
		<Text as="span" role="label" tone="mono-secondary">
			{apiKey.keyPreview}
		</Text>
	);
}
function ApiKeyEnvironmentCell({ apiKey }: { apiKey: ApiKey }) {
	return (
		<Badge variant={apiKey.environment === "live" ? "primary" : "secondary"}>
			{API_KEY_ENVIRONMENT_LABELS[apiKey.environment ?? "test"]}
		</Badge>
	);
}
function ApiKeyStatusCell({ apiKey }: { apiKey: ApiKey }) {
	const status = apiKey.status ?? "active";
	return (
		<Badge variant={apiKeyStatusVariant(apiKey.status)}>
			{status.charAt(0).toUpperCase() + status.slice(1)}
		</Badge>
	);
}
function ApiKeyScopesCell({
	apiKey,
	compact = false,
}: {
	apiKey: ApiKey;
	compact?: boolean;
}) {
	const summary = scopesSummary(apiKey.scopes);
	return compact || apiKey.scopes?.includes("*") ? (
		<Badge variant="outline">{summary}</Badge>
	) : (
		<Text as="span" role="label" tone="secondary">
			{summary}
		</Text>
	);
}
function ApiKeyTimestampCell({ value }: { value: string | null }) {
	useOsFormattingPreferences();
	return (
		<Text as="span" role="label" tone="secondary">
			{keyTimestampLabel(value)}
		</Text>
	);
}

/**
 * Narrow-screen projection of the same credential ledger. A horizontally
 * scrollable eight-column table is appropriate only once every recency and
 * policy column retains useful width. Below the large breakpoint its sticky
 * name and action columns obscure the state people need to scan before
 * rotating or revoking a key.
 */
export function ApiKeyMobileRow({
	apiKey,
	onAction,
}: {
	apiKey: ApiKey;
	onAction: (action: KeyAction) => void;
}) {
	return (
		<li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 px-3 py-3">
			<div className="grid min-w-0 gap-1">
				<ApiKeyNameCell apiKey={apiKey} compact />
				<ApiKeyPreviewCell apiKey={apiKey} />
			</div>
			<ApiKeyActionsMenu apiKey={apiKey} onAction={onAction} />
			<div className="col-span-2 flex flex-wrap items-center gap-1.5">
				<ApiKeyEnvironmentCell apiKey={apiKey} />
				<ApiKeyStatusCell apiKey={apiKey} />
				<ApiKeyScopesCell apiKey={apiKey} compact />
			</div>
			<Text as="span" role="label" tone="secondary" className="col-span-2">
				Last used <ApiKeyTimestampCell value={apiKey.lastUsedAt} /> · Created{" "}
				<ApiKeyTimestampCell value={apiKey.createdAt} />
			</Text>
		</li>
	);
}

export function apiKeyColumns(
	onAction: (action: KeyAction) => void,
): TableColumn<ApiKey>[] {
	return [
		{
			header: "Name",
			cellClassName: "whitespace-normal min-w-[130px] max-w-[180px]",
			sticky: "left",
			accessor: (row) => <ApiKeyNameCell apiKey={row} />,
		},
		{
			header: "Key",
			accessor: (row) => <ApiKeyPreviewCell apiKey={row} />,
		},
		{
			header: "Environment",
			accessor: (row) => <ApiKeyEnvironmentCell apiKey={row} />,
		},
		{
			header: "Status",
			accessor: (row) => <ApiKeyStatusCell apiKey={row} />,
		},
		{
			header: "Permissions",
			accessor: (row) => <ApiKeyScopesCell apiKey={row} />,
		},
		{
			header: "Last used",
			accessor: (row) => <ApiKeyTimestampCell value={row.lastUsedAt} />,
		},
		{
			header: "Created",
			accessor: (row) => <ApiKeyTimestampCell value={row.createdAt} />,
		},
		{
			header: "",
			width: "48px",
			align: "right",
			sticky: "right",
			accessor: (row) => <ApiKeyActionsMenu apiKey={row} onAction={onAction} />,
		},
	];
}
