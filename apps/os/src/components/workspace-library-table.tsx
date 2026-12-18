import { Clock } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { DataTable } from "@/components/kumo/data-table";
import { Link } from "@/components/kumo/link";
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
						header: "Workspace",
						accessor: (entry) => (
							<WorkspaceLibraryLink
								entry={entry}
								pinned={favoritesKnown && !!entry.preference?.favorite}
							/>
						),
					},
					{
						header: "Access",
						accessor: ({ workspace }) => (
							<WorkspaceAccess workspace={workspace} />
						),
						cellClassName: "w-32",
					},
					{
						header: "Last activity",
						accessor: (entry) => <WorkspaceLastActivity entry={entry} />,
						cellClassName: "w-40",
					},
					{
						// The row menu owns its dialogs so they outlive the closed menu.
						header: <span className="sr-only">Actions</span>,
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
				scrollLabel="Workspaces"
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
							Show more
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
		<Link
			className="flex min-w-0 flex-1 items-center gap-3"
			href={`/workspace/${workspace.id}`}
			variant="collection"
		>
			<WorkspaceIdentity
				workspace={workspace}
				description={workspaceDescriptionForDisplay(workspace.description)}
				pinned={pinned}
				meta={meta}
			/>
		</Link>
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
			title={`${entry.preference?.lastOpenedAt ? "Last opened" : "Last changed"} ${absoluteTime(lastUsedAt)}`}
			className="flex items-center gap-1 tabular-nums"
		>
			<Clock size={12} aria-hidden="true" />
			{formatWorkspaceLastUsed(lastUsedAt)}
		</Text>
	);
}
