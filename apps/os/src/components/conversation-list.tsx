import { DotsThree, X } from "@phosphor-icons/react";
import {
	type ReactNode,
	useDeferredValue,
	useId,
	useRef,
	useState,
} from "react";
import {
	ChatActionItems,
	type ConversationAction,
	type ConversationListRow,
	type ConversationRowCommands,
	ConversationRowView,
	rowMenuActions,
	type SelectMode,
} from "@/components/conversation-list-row";
import { ConversationsEmpty } from "@/components/conversations-empty";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { useChatNavigationShortcuts } from "@/components/use-chat-navigation-shortcuts";
import { cn } from "@/lib/utils";

type ConversationGroupLabel =
	| "Pinned"
	| "Today"
	| "Yesterday"
	| "Previous 7 days"
	| "Older";

const DAY_MS = 86_400_000;
/** More rows than a tall screen shows; more of them are drawn right after. */
const FIRST_ROWS = 40;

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
	selectionActions,
	onDropFiles,
	chatShortcuts = false,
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
	/** The menu for several chats. Absent: they cannot be selected together. */
	selectionActions?: (
		conversationIds: string[],
		clear: () => void,
	) => ConversationAction[];
	/** Files dropped on a row that takes them. */
	onDropFiles?: (conversationId: string, files: File[]) => void;
	/** The Chat directory owns the window-level chat navigation keys. */
	chatShortcuts?: boolean;
	className?: string;
}) {
	const [renaming, setRenaming] = useState<string | null>(null);
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
	/** Where a Shift-click starts its range. */
	const anchor = useRef<string | null>(null);
	const list = useRef<HTMLElement>(null);
	// A chat that left the list is no longer selected.
	const selected = rows.filter((row) => picked.has(row.id));
	const clearSelection = () => {
		setPicked(new Set());
		anchor.current = null;
	};
	const openChat = (id: string) => {
		clearSelection();
		onSelect(id);
	};
	const selectMany = (id: string, mode: SelectMode) => {
		if (mode === "range") {
			// The rows on screen, in their order: closed sections have none.
			const shown = [
				...(list.current?.querySelectorAll<HTMLElement>(
					"[data-conversation-id]",
				) ?? []),
			].map((row) => row.dataset.conversationId!);
			const from = shown.indexOf(anchor.current ?? activeId ?? id);
			const to = shown.indexOf(id);
			const start = from < 0 ? to : from;
			anchor.current = shown[start] ?? id;
			setPicked(
				new Set(shown.slice(Math.min(start, to), Math.max(start, to) + 1)),
			);
			return;
		}
		anchor.current = id;
		const next = new Set(selected.map((row) => row.id));
		if (!next.delete(id)) next.add(id);
		setPicked(next);
	};
	const bulkActions =
		selected.length > 0
			? selectionActions?.(
					selected.map((row) => row.id),
					clearSelection,
				)
			: undefined;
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
		!searched && !!row.importedSideChat && !row.pinned && row.id !== activeId;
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
	const shortcutIds = chatShortcuts
		? groups.flatMap((group) =>
				group.rows.filter((row) => !folded(row)).map(({ id }) => id),
			)
		: [];
	const showNumbers = useChatNavigationShortcuts({
		enabled: chatShortcuts,
		renaming: renaming !== null,
		ids: shortcutIds,
		activeId,
		onSelect: openChat,
	});
	const numbers = showNumbers
		? new Map(shortcutIds.slice(0, 9).map((id, index) => [id, index + 1]))
		: undefined;
	const canRename = (row: ConversationListRow) =>
		!!onRename && row.renamable !== false;
	const latest: ConversationRowCommands = {
		select: openChat,
		selectMany,
		leaveSelection: clearSelection,
		startRename: setRenaming,
		rename: (id, title) => {
			onRename?.(id, title);
			setRenaming(null);
		},
		cancelRename: () => setRenaming(null),
		dropFiles: (id, files) => onDropFiles?.(id, files),
		menuActions: (id) => {
			if (picked.has(id) && bulkActions) return bulkActions;
			const row = rows.find((item) => item.id === id);
			return row
				? rowMenuActions(row, canRename(row), !!selectionActions, commands)
				: [];
		},
	};
	const current = useRef(latest);
	current.current = latest;
	const [commands] = useState<ConversationRowCommands>(() => ({
		select: (id) => current.current.select(id),
		selectMany: (id, mode) => current.current.selectMany(id, mode),
		leaveSelection: () => current.current.leaveSelection(),
		startRename: (id) => current.current.startRename(id),
		rename: (id, title) => current.current.rename(id, title),
		cancelRename: () => current.current.cancelRename(),
		dropFiles: (id, files) => current.current.dropFiles(id, files),
		menuActions: (id) => current.current.menuActions(id),
	}));
	const renderRows = (
		items: readonly ConversationListRow[],
		numbered = false,
	) => (
		<ul className="m-0 grid min-w-0 grid-cols-1 list-none gap-0.5 p-0">
			{items.map((row) => {
				const isPicked = picked.has(row.id);
				return (
					<ConversationRowView
						active={row.id === activeId}
						commands={commands}
						disabled={menusDisabled}
						hasMenu={
							isPicked && bulkActions
								? bulkActions.length > 0
								: canRename(row) || !!row.actions?.length
						}
						key={row.id}
						maxLength={maxTitleLength}
						renaming={renaming === row.id && !!onRename}
						row={row}
						selectable={!!selectionActions}
						selected={isPicked}
						selecting={selected.length > 0}
						shortcutNumber={numbered ? numbers?.get(row.id) : undefined}
						takesFiles={!!onDropFiles && !!row.takesFiles}
					/>
				);
			})}
		</ul>
	);
	return (
		<nav
			aria-label="Chats"
			className={cn("flex min-w-0 flex-col gap-4", className)}
			data-active-conversation={activeId ?? "new"}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || selected.length === 0) return;
				// A menu open on a row closes first.
				if (!list.current?.contains(event.target as Node)) return;
				event.preventDefault();
				clearSelection();
			}}
			ref={list}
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
			{bulkActions ? (
				<div className="sticky top-0 z-10 flex items-center gap-1 rounded-lg border border-kumo-hairline bg-kumo-base pl-3">
					<Text
						as="span"
						aria-live="polite"
						className="min-w-0 flex-1"
						role="label"
						weight="medium"
					>
						{selected.length} selected
					</Text>
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									aria-label="Actions for the selected chats"
									disabled={menusDisabled}
									icon={<DotsThree size={16} weight="bold" />}
									size="icon"
									variant="ghost"
								/>
							}
						/>
						<DropdownMenuContent align="end">
							<ChatActionItems actions={bulkActions} />
						</DropdownMenuContent>
					</DropdownMenu>
					<Button
						aria-label="Clear selection"
						icon={<X size={14} />}
						onClick={clearSelection}
						size="icon"
						variant="ghost"
					/>
				</div>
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
				<ConversationSections
					folded={folded}
					groups={groups}
					renderRows={renderRows}
					shelves={shelves}
				/>
			)}
			{footer}
		</nav>
	);
}

type RowGroup = {
	key: string;
	label: string;
	rows: readonly ConversationListRow[];
};

/** The rows under their headings, then the closed sections. */
function ConversationSections({
	groups,
	shelves,
	folded,
	renderRows,
}: {
	groups: readonly RowGroup[];
	shelves: readonly RowGroup[];
	/** Kept under "Imported side chats" at the end of its group. */
	folded: (row: ConversationListRow) => boolean;
	renderRows: (
		rows: readonly ConversationListRow[],
		numbered?: boolean,
	) => ReactNode;
}) {
	const headingPrefix = useId();
	// Many new rows first draw what fits a screen, without holding it back for
	// the rows below. The closed sections always stay, so an open one stays open.
	const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
	const drawn = useDeferredValue(total, 0);
	let room =
		total - drawn > FIRST_ROWS
			? Math.max(drawn, FIRST_ROWS)
			: Number.POSITIVE_INFINITY;
	const shown = groups
		.map((group) => {
			const rows = group.rows.filter((row) => !folded(row)).slice(0, room);
			room -= rows.length;
			return { ...group, rows, foldedRows: group.rows.filter(folded) };
		})
		.filter((group) => group.rows.length > 0 || group.foldedRows.length > 0);
	return (
		<div className="grid min-w-0 grid-cols-1 gap-4">
			{shown.map((group) => {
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
						{renderRows(group.rows, true)}
						{group.foldedRows.length > 0 && (
							<Collapsible>
								<CollapsibleDefaultTrigger className="w-full">
									Imported side chats
								</CollapsibleDefaultTrigger>
								<CollapsibleContent>
									{renderRows(group.foldedRows)}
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
	);
}
