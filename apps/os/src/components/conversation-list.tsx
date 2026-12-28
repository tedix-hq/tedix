import { type ReactNode, useId, useState } from "react";
import {
	type ConversationListRow,
	ConversationRowView,
} from "@/components/conversation-list-row";
import { ConversationsEmpty } from "@/components/conversations-empty";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { cn } from "@/lib/utils";

type ConversationGroupLabel =
	| "Pinned"
	| "Today"
	| "Yesterday"
	| "Previous 7 days"
	| "Older";

const DAY_MS = 86_400_000;

/**
 * Rows under Pinned, then by the calendar day they were last used, in the
 * reader's own time zone, newest first. An empty group is left out.
 */
function groupConversationRows<
	T extends Pick<ConversationListRow, "at" | "pinned">,
>(
	rows: readonly T[],
	now: Date,
): Array<{ label: ConversationGroupLabel; rows: T[] }> {
	const today = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate(),
	).getTime();
	const groups: Record<ConversationGroupLabel, T[]> = {
		Pinned: [],
		Today: [],
		Yesterday: [],
		"Previous 7 days": [],
		Older: [],
	};
	for (const row of rows.toSorted(
		(a, b) => Date.parse(b.at) - Date.parse(a.at),
	)) {
		const at = new Date(row.at);
		const day = new Date(
			at.getFullYear(),
			at.getMonth(),
			at.getDate(),
		).getTime();
		const days = Number.isFinite(day)
			? Math.round((today - day) / DAY_MS)
			: Number.POSITIVE_INFINITY;
		groups[
			row.pinned
				? "Pinned"
				: days <= 0
					? "Today"
					: days === 1
						? "Yesterday"
						: days < 7
							? "Previous 7 days"
							: "Older"
		].push(row);
	}
	return (Object.keys(groups) as ConversationGroupLabel[])
		.filter((label) => groups[label].length > 0)
		.map((label) => ({ label, rows: groups[label] }));
}

/** Shared by workspace chat and /chat; each parent supplies its own rows and mutations. */
export function ConversationListView({
	rows,
	groups: suppliedGroups,
	activeId,
	onSelect,
	onRename,
	maxTitleLength = 80,
	query,
	onQueryChange,
	searching = false,
	toolbar,
	empty,
	placeholder,
	footer,
	now = new Date(),
	menusDisabled = false,
	className,
}: {
	rows: readonly ConversationListRow[];
	groups?: { key: string; label: string; rows: ConversationListRow[] }[];
	activeId: string | null;
	onSelect: (conversationId: string) => void;
	/** Null or absent: no row can be renamed. */
	onRename?: ((conversationId: string, title: string) => void) | null;
	maxTitleLength?: number;
	/** With `onQueryChange`, a search field sits above a list that has rows or a query. */
	query?: string;
	onQueryChange?: (query: string) => void;
	/** The search is still loading. */
	searching?: boolean;
	/** Buttons above the search field: New, Archived, Agents. */
	toolbar?: ReactNode;
	/** Shown when there are no rows and no search. */
	empty?: ReactNode;
	/** Shown instead of an empty list while the rows load. */
	placeholder?: ReactNode;
	/** Below the list: Show older, errors, dialogs. */
	footer?: ReactNode;
	now?: Date;
	/** Row menus show but cannot open: nothing can be changed now. */
	menusDisabled?: boolean;
	className?: string;
}) {
	const [renaming, setRenaming] = useState<string | null>(null);
	const headingPrefix = useId();
	const searched = query?.trim();
	// A search lists every match together.
	const shelved = (shelf: "snoozed" | "settled") =>
		searched ? [] : rows.filter((row) => row.shelf === shelf);
	const listed = searched ? rows : rows.filter((row) => !row.shelf);
	const shelves = [
		{ key: "snoozed", label: "Snoozed", rows: shelved("snoozed") },
		{ key: "settled", label: "Settled", rows: shelved("settled") },
	].filter((shelf) => shelf.rows.length > 0);
	const folded = (row: ConversationListRow) =>
		!searched && row.importedSideChat && !row.pinned && row.id !== activeId;
	const groups = suppliedGroups
		?.map((group) =>
			searched
				? group
				: { ...group, rows: group.rows.filter((row) => !row.shelf) },
		)
		.filter((group) => group.rows.length > 0) ?? [
		...groupConversationRows(
			listed.filter((row) => !folded(row)),
			now,
		).map((group) => ({ ...group, key: group.label })),
		...(listed.some(folded)
			? [{ key: "imported-side-chats", label: "", rows: listed.filter(folded) }]
			: []),
	];
	const renderRows = (items: readonly ConversationListRow[]) => (
		<ul className="m-0 grid min-w-0 grid-cols-1 list-none gap-0.5 p-0">
			{items.map((row) => (
				<ConversationRowView
					active={row.id === activeId}
					disabled={menusDisabled}
					key={row.id}
					maxLength={maxTitleLength}
					onCancelRename={() => setRenaming(null)}
					onRename={(title) => {
						onRename?.(row.id, title);
						setRenaming(null);
					}}
					onSelect={() => onSelect(row.id)}
					onStartRename={
						onRename && row.renamable !== false
							? () => setRenaming(row.id)
							: null
					}
					renaming={renaming === row.id && !!onRename}
					row={row}
				/>
			))}
		</ul>
	);
	return (
		<nav
			aria-label="Chats"
			className={cn("flex min-w-0 flex-col gap-4", className)}
			data-active-conversation={activeId ?? "new"}
		>
			{toolbar}
			{/* Nothing to search yet: the empty state stands alone. */}
			{onQueryChange && (rows.length > 0 || query) ? (
				<SearchInput
					aria-busy={searching}
					aria-label="Search chats"
					maxLength={200}
					onChange={(event) => onQueryChange(event.target.value)}
					placeholder="Search chats…"
					value={query ?? ""}
				/>
			) : null}
			{rows.length === 0 && placeholder ? (
				placeholder
			) : rows.length === 0 ? (
				searched ? (
					<ConversationsEmpty
						description={`No chats match “${searched}”.`}
						title="No chats found"
					>
						{onQueryChange ? (
							<Button
								onClick={() => onQueryChange("")}
								size="sm"
								variant="secondary"
							>
								Clear search
							</Button>
						) : null}
					</ConversationsEmpty>
				) : (
					(empty ?? <ConversationsEmpty />)
				)
			) : (
				<div className="grid min-w-0 grid-cols-1 gap-4">
					{groups.map((group) => {
						const headingId = `${headingPrefix}-${group.key}`;
						return (
							<section
								aria-labelledby={group.label ? headingId : undefined}
								className="min-w-0"
								key={group.key}
							>
								{group.label && (
									<Text
										as="h3"
										className="m-0 mb-1 px-3"
										id={headingId}
										role="label"
										tone="secondary"
										weight="medium"
									>
										{group.label}
									</Text>
								)}
								{renderRows(group.rows.filter((row) => !folded(row)))}
								{group.rows.some(folded) && (
									<Collapsible>
										<CollapsibleDefaultTrigger className="w-full">
											Imported side chats
										</CollapsibleDefaultTrigger>
										<CollapsibleContent>
											{renderRows(group.rows.filter(folded))}
										</CollapsibleContent>
									</Collapsible>
								)}
							</section>
						);
					})}
					{shelves.map((shelf) => (
						<Collapsible key={shelf.key}>
							<CollapsibleDefaultTrigger className="w-full">
								{`${shelf.label} (${shelf.rows.length})`}
							</CollapsibleDefaultTrigger>
							<CollapsibleContent>{renderRows(shelf.rows)}</CollapsibleContent>
						</Collapsible>
					))}
				</div>
			)}
			{footer}
		</nav>
	);
}
