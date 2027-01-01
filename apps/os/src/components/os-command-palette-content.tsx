import { MagnifyingGlass } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	CommandPalette,
	CommandPaletteTitle,
} from "@/components/kumo/command-palette";
import { Kbd } from "@/components/kumo/kbd";
import {
	highlightParts,
	PALETTE_LIST_LIMIT,
	type PaletteCommand,
	type PaletteGroup,
} from "@/components/os-command-palette-search";
import { Text } from "@/components/kumo/text";
import { EntityAvatar } from "@/shared/entity-avatar";

function Highlighted({
	text,
	query,
	fuzzyTitle,
}: {
	text: string;
	query: string;
	fuzzyTitle?: boolean;
}) {
	return (
		<>
			{highlightParts(text, query, fuzzyTitle).map((part, index) =>
				part.match ? (
					<mark
						className="rounded-xs bg-kumo-warning-tint text-inherit"
						key={index}
					>
						{part.text}
					</mark>
				) : (
					part.text
				),
			)}
		</>
	);
}

export function OsCommandPaletteContent({
	currentWorkspaceId,
	organizationName,
	searchQuery,
	commandsOnly,
	filtering,
	filtersOpen,
	toggleFilters,
	filters,
	resourceCount,
	unavailableResources,
	retrying,
	retryFailedResources,
	loadingResources,
	chatsPartlySearched,
	resultCount,
	select,
	onClose,
}: {
	currentWorkspaceId: string | undefined;
	organizationName: string;
	searchQuery: string;
	commandsOnly: boolean;
	filtering: boolean;
	filtersOpen: boolean;
	toggleFilters: () => void;
	filters: ReactNode;
	resourceCount: number;
	unavailableResources: { label: string; cached: boolean }[];
	retrying: boolean;
	retryFailedResources: () => void;
	loadingResources: boolean;
	chatsPartlySearched: boolean;
	resultCount: number;
	select: (command: PaletteCommand) => void;
	onClose: () => void;
}) {
	const hasSearch = Boolean(searchQuery.trim());
	const showSearchEmpty =
		!loadingResources &&
		!commandsOnly &&
		resultCount === 0 &&
		(hasSearch || filtering);
	return (
		<>
			<CommandPaletteTitle className="sr-only">
				Quick search
			</CommandPaletteTitle>
			<CommandPalette.Input
				aria-label="Search OS pages and resources"
				autoComplete="off"
				className="type-tedix-control"
				leading={<MagnifyingGlass size={16} className="text-kumo-subtle" />}
				placeholder={
					currentWorkspaceId
						? "Search files, apps, work, and more, or type > for commands"
						: "Search pages, work, tedis, apps, and more…"
				}
			/>
			{!commandsOnly && (
				<div className="flex items-center justify-between gap-2 px-3 pb-2">
					<Button
						size="sm"
						variant="ghost"
						aria-expanded={filtersOpen}
						onClick={toggleFilters}
					>
						{filtering ? "Filters applied" : "Filters"}
					</Button>
					{filtering && chatsPartlySearched && (
						<span className="type-tedix-caption text-kumo-subtle">
							{PALETTE_LIST_LIMIT} workspaces searched for chat answers.
						</span>
					)}
				</div>
			)}
			{filters}
			<CommandPalette.List>
				{unavailableResources.length > 0 ? (
					<Alert
						role="status"
						aria-label="Resource availability"
						variant="warning"
						className="mb-2"
					>
						<AlertTitle>
							{unavailableResources.length === resourceCount
								? "Resources unavailable"
								: "Some resources unavailable"}
						</AlertTitle>
						<AlertDescription>
							Could not load:{" "}
							{unavailableResources.map(({ label }) => label).join(", ")}.
							{unavailableResources.some(({ cached }) => cached)
								? " Saved results may be out of date."
								: " Pages and available results still work."}
						</AlertDescription>
						<Button
							type="button"
							size="sm"
							variant="outline"
							className="mt-2 justify-self-start"
							disabled={retrying}
							onClick={retryFailedResources}
						>
							{retrying ? "Retrying resources…" : "Retry unavailable resources"}
						</Button>
					</Alert>
				) : null}
				{loadingResources ? (
					<div role="status" aria-label="Loading resources">
						<CommandPalette.Loading />
					</div>
				) : null}
				{showSearchEmpty ? (
					<div role="status" className="grid gap-1 px-2 py-3">
						<Text as="p" weight="medium" className="wrap-anywhere">
							{hasSearch
								? `No matches for “${searchQuery.trim()}”${unavailableResources.length > 0 ? " in the sources that loaded" : ""}`
								: "Nothing matches these filters"}
						</Text>
						<Text as="p" role="label" tone="secondary">
							{filtering
								? "Try changing or clearing your filters."
								: "Try a word from the current title or the text. For a scan, try its file name."}
							{chatsPartlySearched
								? ` Chats are searched in ${PALETTE_LIST_LIMIT} workspaces at a time; open a workspace to search its chats.`
								: ""}{" "}
							Private chats, and files and workspaces you cannot open, are not
							shown.
						</Text>
					</div>
				) : null}
				<CommandPalette.Results>
					{(group: PaletteGroup) => (
						<CommandPalette.Group key={group.id} items={group.items}>
							<CommandPalette.GroupLabel>
								{group.label}
							</CommandPalette.GroupLabel>
							<CommandPalette.Items>
								{(item: PaletteCommand) => {
									const Icon = item.icon;
									const taskResult = group.id === "work-items";
									const wrapsSubtitle = taskResult || item.serverMatch;
									const target =
										item.workspace?.name ?? item.target ?? organizationName;
									const details = [
										...new Set([target, ...item.description.split(" · ")]),
									].filter(
										(part) =>
											part &&
											((taskResult && part === target) ||
												(part !== item.title &&
													`Go to ${part}` !== item.title)),
									);
									if (item.formerTitle)
										details.push(`Former title: ${item.formerTitle}`);
									const subtitle = details.join(" · ");
									return (
										<CommandPalette.Item
											key={item.id}
											className={wrapsSubtitle ? "items-start" : undefined}
											disabled={item.disabled}
											onClick={() => select(item)}
											value={item}
										>
											{item.workspace ? (
												<EntityAvatar
													id={item.workspace.id}
													name={item.workspace.name}
													image={item.workspace.iconUrl}
													imageFit="contain"
													kind="workspace"
													role={
														item.workspace.visibility === "private"
															? "private"
															: undefined
													}
													className="size-6 shrink-0 rounded-md"
												/>
											) : (
												<span className="flex h-lh shrink-0 items-center text-kumo-subtle">
													<Icon size={16} />
												</span>
											)}
											<div className="min-w-0 flex-1">
												<div className="wrap-anywhere font-medium text-kumo-default">
													<Highlighted
														text={item.title}
														query={searchQuery}
														fuzzyTitle={item.fuzzyTitle}
													/>
												</div>
												<div
													className={`type-tedix-caption text-kumo-subtle ${wrapsSubtitle ? "wrap-anywhere" : "truncate"}`}
													title={subtitle}
												>
													<Highlighted text={subtitle} query={searchQuery} />
												</div>
											</div>
											{item.shortcut ? <Kbd>{item.shortcut}</Kbd> : null}
										</CommandPalette.Item>
									);
								}}
							</CommandPalette.Items>
						</CommandPalette.Group>
					)}
				</CommandPalette.Results>
				{loadingResources || showSearchEmpty ? null : (
					<CommandPalette.Empty>
						{commandsOnly
							? "No matching commands"
							: unavailableResources.length > 0
								? "No matches in available pages or resources"
								: "No matching pages or resources"}
					</CommandPalette.Empty>
				)}
			</CommandPalette.List>
			<CommandPalette.Footer>
				<span>
					{resultCount} {resultCount === 1 ? "result" : "results"}
				</span>
				{/* A phone has no Escape key, and with its keyboard open the search
				    covers the page behind it, so closing needs its own button. */}
				<Button
					className="sm:hidden"
					onClick={() => onClose()}
					size="sm"
					variant="ghost"
				>
					Close
				</Button>
				<span className="flex items-center gap-3 max-sm:hidden">
					<span className="flex items-center gap-1">
						<Kbd>↑↓</Kbd> navigate
					</span>
					<span className="flex items-center gap-1">
						<Kbd>↵</Kbd> open
					</span>
					<span className="flex items-center gap-1">
						<Kbd>esc</Kbd> close
					</span>
				</span>
			</CommandPalette.Footer>
		</>
	);
}
