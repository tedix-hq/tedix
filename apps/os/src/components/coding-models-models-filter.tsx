import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { SearchInput } from "@/components/kumo/search-input";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { errorText, type QueryState } from "./coding-models-shared";

export function ModelsFilterBar({
	providerName,
	filter,
	onFilter,
	total,
	shownCount,
	canEdit,
	busy,
	catalogState,
	onRefreshModels,
}: {
	providerName: string;
	filter: string;
	onFilter: (value: string) => void;
	total: number;
	shownCount: number;
	canEdit: boolean;
	busy: boolean;
	catalogState: QueryState;
	/** Gateways only: list the gateway's models again; resolves to a plain result line. */
	onRefreshModels?: () => Promise<string>;
}) {
	const [refresh, setRefresh] = useState<{
		running: boolean;
		text?: string;
		error?: boolean;
	}>({ running: false });
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<SearchInput
					containerClassName="min-w-0 flex-1 sm:max-w-72"
					aria-label={`Search ${providerName} models`}
					placeholder={`Search ${total} ${total === 1 ? "model" : "models"}`}
					value={filter}
					onChange={(event) => onFilter(event.target.value)}
				/>
				{canEdit && onRefreshModels && (
					<Button
						size="sm"
						variant="outline"
						disabled={busy || refresh.running}
						onClick={() => {
							setRefresh({ running: true });
							onRefreshModels()
								.then((text) => setRefresh({ running: false, text }))
								.catch((error) =>
									setRefresh({
										running: false,
										text: errorText(error),
										error: true,
									}),
								);
						}}
					>
						{refresh.running ? "Refreshing…" : "Refresh models"}
					</Button>
				)}
				<Text role="caption" tone="secondary" className="ms-auto">
					{shownCount} of {total} on
				</Text>
			</div>
			{refresh.text && (
				<Text
					role="caption"
					tone={refresh.error ? "error" : "secondary"}
					aria-live="polite"
				>
					{refresh.text}
				</Text>
			)}
			{catalogState.isPending && (
				<Skeleton
					className="h-4 w-56"
					role="status"
					aria-busy="true"
					aria-label="Loading model details from models.dev"
				/>
			)}
			{catalogState.isError && (
				<div className="flex flex-wrap items-center gap-2">
					<Text role="caption" tone="secondary">
						Model details from models.dev are unavailable. The models below
						still work.
					</Text>
					<Button
						size="sm"
						variant="outline"
						disabled={catalogState.isFetching}
						onClick={() => void catalogState.refetch()}
					>
						Try again
					</Button>
				</div>
			)}
		</>
	);
}

export function ModelsSelectionToolbar({
	count,
	busy,
	onTurnOn,
	onTurnOff,
	onClear,
}: {
	count: number;
	busy: boolean;
	onTurnOn: () => void;
	onTurnOff: () => void;
	onClear: () => void;
}) {
	return (
		<div
			role="toolbar"
			aria-label="Selected models"
			className="flex flex-wrap items-center gap-2 rounded-lg bg-kumo-recessed px-3 py-2"
		>
			<Text as="span" role="caption">
				{count} selected
			</Text>
			<Button size="sm" variant="outline" disabled={busy} onClick={onTurnOn}>
				Turn on
			</Button>
			<Button size="sm" variant="outline" disabled={busy} onClick={onTurnOff}>
				Turn off
			</Button>
			<Button size="sm" variant="ghost" className="ms-auto" onClick={onClear}>
				Clear
			</Button>
		</div>
	);
}
