import { germanCopy } from "@/shared/os-copy-de";
import type { ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { DataTable } from "@/components/kumo/data-table";
import { Text } from "@/components/kumo/text";
import { absoluteTime } from "@/lib/time";
import {
	formatWorkspaceLastUsed,
	workspaceDescriptionForDisplay,
	workspaceLastUsedAt,
	type WorkspaceLibraryEntry,
} from "@/lib/workspace-library";
import { WorkspaceAccess, WorkspaceIdentity } from "./workspace-library-cells";
import { WorkspaceListRow } from "./workspace-list-row";
import { WorkspaceRowMenu, type WorkspaceRowPin } from "./workspace-row-menu";

export function WorkspaceLibraryTable({
	entries,
	workspaceCount,
	showWorkspaceCount,
	onShowMore,
	favoritesKnown,
	getWorkspacePin,
}: {
	entries: WorkspaceLibraryEntry[];
	workspaceCount: number;
	showWorkspaceCount: boolean;
	onShowMore: () => void;
	favoritesKnown: boolean;
	getWorkspacePin: (entry: WorkspaceLibraryEntry) => WorkspaceRowPin;
}) {
	return (
		<>
			<DataTable
				data={entries}
				columns={[
					{
						header: germanCopy("Workspace", "Arbeitsbereich"),
						cellClassName: "whitespace-normal",
						accessor: (entry) => (
							<WorkspaceLibraryLink
								entry={entry}
								pinned={favoritesKnown && !!entry.preference?.favorite}
							/>
						),
					},
					{
						header: germanCopy("Access", "Zugriff"),
						accessor: ({ workspace }) => (
							<WorkspaceAccess workspace={workspace} />
						),
						cellClassName: "w-32",
					},
					{
						header: germanCopy("Last activity", "Letzte Aktivität"),
						accessor: (entry) => <WorkspaceLastActivity entry={entry} />,
						cellClassName: "w-40",
					},
					{
						// The row menu owns its dialogs so they outlive the closed menu.
						header: (
							<span className="sr-only">
								{germanCopy("Actions", "Aktionen")}
							</span>
						),
						cellClassName: "w-12",
						accessor: (entry) => (
							<WorkspaceRowMenu
								workspace={entry.workspace}
								pin={getWorkspacePin(entry)}
							/>
						),
					},
				]}
				rowKey={({ workspace }) => workspace.id}
				scrollLabel={germanCopy("Workspaces", "Arbeitsbereiche")}
				collectionItem={(entry) => (
					<WorkspaceRowMenu
						workspace={entry.workspace}
						pin={getWorkspacePin(entry)}
						render={<WorkspaceListRow />}
					>
						<WorkspaceLibraryLink
							entry={entry}
							pinned={favoritesKnown && !!entry.preference?.favorite}
							meta={<WorkspaceLastActivity entry={entry} />}
						/>
					</WorkspaceRowMenu>
				)}
			/>
			{showWorkspaceCount ? (
				<div
					aria-live="polite"
					className="flex flex-col items-center justify-between gap-2 sm:flex-row"
				>
					<Text as="p" role="label" tone="secondary">
						Showing {entries.length} of {workspaceCount} workspaces
					</Text>
					{entries.length < workspaceCount ? (
						<Button
							className="w-full sm:w-auto"
							onClick={onShowMore}
							variant="outline"
						>
							{germanCopy("Show more", "Mehr anzeigen")}
						</Button>
					) : null}
				</div>
			) : null}
		</>
	);
}

function WorkspaceLibraryLink({
	entry,
	pinned,
	meta,
}: {
	entry: WorkspaceLibraryEntry;
	pinned: boolean;
	meta?: ReactNode;
}) {
	const { workspace } = entry;
	return (
		<div className="relative flex min-w-0 flex-1 items-center gap-3">
			<WorkspaceIdentity
				workspace={workspace}
				href={`/workspace/${workspace.id}`}
				description={workspaceDescriptionForDisplay(workspace.description)}
				pinned={pinned}
				meta={meta}
			/>
		</div>
	);
}

function WorkspaceLastActivity({ entry }: { entry: WorkspaceLibraryEntry }) {
	const lastUsedAt = workspaceLastUsedAt(entry);
	if (!lastUsedAt) return null;
	return (
		<Text
			as="span"
			role="label"
			tone="secondary"
			title={`${entry.preference?.lastOpenedAt ? germanCopy("Last opened", "Zuletzt geöffnet") : germanCopy("Last changed", "Zuletzt geändert")} ${absoluteTime(lastUsedAt)}`}
			className="tabular-nums"
		>
			{formatWorkspaceLastUsed(lastUsedAt)}
		</Text>
	);
}
