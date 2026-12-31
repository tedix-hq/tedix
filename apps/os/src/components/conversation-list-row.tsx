import { germanCopy } from "@/shared/os-copy-de";
import {
	CheckSquare,
	DotsThree,
	PencilSimple,
	PushPin,
} from "@phosphor-icons/react";
import {
	isValidElement,
	type KeyboardEvent,
	memo,
	type MouseEvent,
	type ReactNode,
} from "react";
import { RenameField } from "@/components/conversation-rename-field";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "@/components/kumo/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Loader } from "@/components/kumo/loader";
import { Kbd } from "@/components/kumo/kbd";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	WithTooltip,
} from "@/components/kumo/tooltip";
import { UnreadBadge } from "@/components/unread-badge";
import {
	FILE_DROP_ROW,
	useChatFileDrop,
} from "@/components/use-chat-file-drop";
import { canDragChats } from "@/components/chat-group-section";
import { cn } from "@/lib/utils";

export type ConversationAction = {
	label: string;
	icon: ReactNode;
	onSelect: () => void;
	/** It opens a dialog or a name field. */
	opens?: true;
	destructive?: boolean;
	disabled?: boolean;
	title?: string;
};

/** A closing menu gives the focus back first; then what it opened takes it. */
export const afterMenuCloses = (open: () => void) => setTimeout(open);

const runAction = ({ opens, onSelect }: ConversationAction) =>
	opens ? afterMenuCloses(onSelect) : onSelect();

/** A chat's actions as items of the "…" menu. */
export function ChatActionItems({
	actions,
}: {
	actions: readonly ConversationAction[];
}) {
	return actions.map((action) => (
		<DropdownMenuItem
			disabled={action.disabled}
			key={action.label}
			onClick={() => runAction(action)}
			title={action.title}
			variant={action.destructive ? "destructive" : undefined}
		>
			{action.icon}
			{action.label}
		</DropdownMenuItem>
	));
}

export type ConversationListRow = {
	id: string;
	title: string;
	workspaceId?: string | null;
	/** When someone last wrote in it; it files the row under a day. */
	at: string;
	activityLabel?: string;
	pinned?: boolean;
	importedSideChat?: true;
	archived?: boolean;
	/** Shown before the title: a workspace or tedi picture. */
	leading?: ReactNode;
	/** The tedi that answers in it, when one does. */
	answeredBy?: string | null;
	/** Started by an automation, not a person. */
	automated?: boolean;
	working?: boolean;
	/** What the working turn is doing now, when known. */
	step?: string | null;
	/** The words of a reply a search found in it. */
	match?: string;
	/** A request in it waits for the person. */
	needsYou?: boolean;
	unread?: number;
	/** The person marked it unread. */
	markedUnread?: boolean;
	/** Kept under a closed section of the list, out of the way. */
	shelf?: "snoozed" | "settled";
	/** Why it is there, shown where a search lists it among the others. */
	shelfNote?: string;
	/** Shows a change the server has not confirmed yet. */
	pending?: boolean;
	/** Files dropped on the row go to its message box. */
	takesFiles?: boolean;
	/** False leaves Rename out of this row's menu. */
	renamable?: boolean;
	/** Menu entries after Rename. None and not renamable: no menu. */
	actions?: ConversationAction[];
};

/** How a click or key press changes which chats are selected. */
export type SelectMode = "toggle" | "range";

function selectMode(event: MouseEvent | KeyboardEvent): SelectMode | null {
	if (event.shiftKey) return "range";
	return event.metaKey || event.ctrlKey ? "toggle" : null;
}

/**
 * What a row can do. The list keeps one object for all its rows, so a row is
 * drawn again only when something it shows changed.
 */
export type ConversationRowCommands = {
	select: (id: string) => void;
	selectMany: (id: string, mode: SelectMode) => void;
	leaveSelection: () => void;
	startRename: (id: string) => void;
	rename: (id: string, title: string) => void;
	cancelRename: () => void;
	dropFiles: (id: string, files: File[]) => void;
	/** Drags it, or all selected chats, to a group. */
	startDrag: (id: string, transfer: DataTransfer) => void;
	/** The row's own menu, or that of all selected chats. Read as it opens. */
	menuActions: (id: string) => ConversationAction[];
};

/** A chat's own menu: Rename, what its list offers, and Select. */
export function rowMenuActions(
	row: ConversationListRow,
	renamable: boolean,
	selectable: boolean,
	commands: ConversationRowCommands,
): ConversationAction[] {
	return [
		...(renamable
			? [
					{
						label: "Rename",
						icon: <PencilSimple aria-hidden size={14} />,
						opens: true as const,
						onSelect: () => commands.startRename(row.id),
					},
				]
			: []),
		...(row.actions ?? []),
		...(selectable && row.actions?.length
			? [
					{
						label: "Select",
						icon: <CheckSquare aria-hidden size={14} />,
						onSelect: () => commands.selectMany(row.id, "toggle"),
					},
				]
			: []),
	];
}
type ConversationRowProps = {
	row: ConversationListRow;
	commands: ConversationRowCommands;
	active: boolean;
	disabled: boolean;
	renaming: boolean;
	maxLength: number;
	hasMenu: boolean;
	/** One of several chats picked in the list. */
	selected: boolean;
	/** Some chat in the list is picked. */
	selecting: boolean;
	/** False: only one chat at a time can be acted on. */
	selectable: boolean;
	takesFiles: boolean;
	/** It can be dragged to one of the person's groups. */
	draggable: boolean;
	shortcutNumber?: number;
};

function sameFields(
	before: object,
	after: object,
	same: (key: string, a: unknown, b: unknown) => boolean = (_, a, b) =>
		Object.is(a, b),
): boolean {
	const a = before as Record<string, unknown>;
	const b = after as Record<string, unknown>;
	return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) =>
		same(key, a[key], b[key]),
	);
}

/** Lists build their rows afresh, so a row is compared by what it shows. */
function sameRow(before: ConversationListRow, after: ConversationListRow) {
	return sameFields(before, after, (key, a, b) => {
		if (Object.is(a, b)) return true;
		if (key === "leading")
			return (
				isValidElement<object>(a) &&
				isValidElement<object>(b) &&
				a.type === b.type &&
				sameFields(a.props, b.props)
			);
		// Their functions are read when the menu opens; an open menu shows these.
		if (key === "actions") {
			const [was, now] = [before.actions, after.actions];
			return (
				was?.length === now?.length &&
				!!was?.every(
					(action, index) =>
						action.label === now![index]!.label &&
						action.title === now![index]!.title &&
						action.disabled === now![index]!.disabled,
				)
			);
		}
		return false;
	});
}

function ContextMenuActions({
	id,
	commands,
}: {
	id: string;
	commands: ConversationRowCommands;
}) {
	return commands.menuActions(id).map((action) => (
		<ContextMenuItem
			disabled={action.disabled}
			key={action.label}
			onClick={() => runAction(action)}
			title={action.title}
			variant={action.destructive ? "danger" : undefined}
		>
			{action.icon}
			{action.label}
		</ContextMenuItem>
	));
}

function DropdownMenuActions({
	id,
	commands,
}: {
	id: string;
	commands: ConversationRowCommands;
}) {
	return <ChatActionItems actions={commands.menuActions(id)} />;
}

export const ConversationRowView = memo(ConversationRow, (before, after) =>
	sameFields(before, after, (key, a, b) =>
		key === "row" ? sameRow(before.row, after.row) : Object.is(a, b),
	),
);

function ConversationRow({
	row,
	commands,
	active,
	disabled,
	renaming,
	maxLength,
	hasMenu,
	selected,
	selecting,
	selectable,
	takesFiles,
	draggable,
	shortcutNumber,
}: ConversationRowProps) {
	const fileDrop = useChatFileDrop(
		() => takesFiles && !renaming,
		(files) => {
			void files.then(
				(picked) => {
					if (picked.length) commands.dropFiles(row.id, picked);
				},
				(error: Error) =>
					toast.error(`${error.message} No files from this drop were added.`),
			);
		},
	);
	const label = row.activityLabel
		? `${row.title} · ${row.activityLabel}`
		: row.title;
	const multiline = Boolean(row.match || row.activityLabel);
	const detail = row.working && row.step ? row.step : row.answeredBy;
	const content = (
		<>
			{renaming ? (
				<div className="flex min-w-0 px-1 py-1">
					<RenameField
						maxLength={maxLength}
						onCancel={commands.cancelRename}
						onSave={(title) => commands.rename(row.id, title)}
						title={row.title}
					/>
				</div>
			) : (
				<Tooltip>
					<TooltipTrigger
						render={
							<Button
								data-chat-result=""
								aria-current={active ? "true" : undefined}
								className={cn(
									"min-h-9 w-full min-w-0 justify-start gap-2 rounded-lg bg-transparent px-3 text-left font-normal! max-sm:min-h-11 coarse:min-h-11 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:ring-inset",
									hasMenu && "pr-10",
									multiline && "flex-col items-stretch gap-1 py-2",
								)}
								multiline={multiline}
								aria-pressed={selecting ? selected : undefined}
								onClick={(event) => {
									const touch =
										"pointerType" in event.nativeEvent &&
										event.nativeEvent.pointerType === "touch";
									// While selecting, a finger has no modifier key to hold.
									const mode =
										selectMode(event) ?? (selecting && touch ? "toggle" : null);
									if (mode && selectable) commands.selectMany(row.id, mode);
									else commands.select(row.id);
								}}
								onKeyDown={(event) => {
									if (
										hasMenu &&
										!disabled &&
										(event.key === "ContextMenu" ||
											(event.shiftKey && event.key === "F10"))
									) {
										event.preventDefault();
										if (event.repeat) return;
										const button = event.currentTarget;
										const { left, bottom } = button.getBoundingClientRect();
										button.dispatchEvent(
											new MouseEvent("contextmenu", {
												bubbles: true,
												cancelable: true,
												clientX: left,
												clientY: bottom,
												button: 2,
											}),
										);
										return;
									}
									if (event.key !== "Enter" && event.key !== " ") return;
									const mode = selectMode(event);
									if (!mode || !selectable) return;
									event.preventDefault();
									commands.selectMany(row.id, mode);
								}}
								variant="ghost"
							/>
						}
					>
						<span className="flex w-full min-w-0 items-center gap-2">
							{row.leading}
							<Text
								as="span"
								className="min-w-0 flex-1"
								data-slot="conversation-title"
								role="body"
								tone={active ? "strong" : "default"}
								truncate
								weight={active ? "medium" : "normal"}
							>
								{row.title}
							</Text>
							{shortcutNumber ? (
								<Kbd aria-hidden="true">{shortcutNumber}</Kbd>
							) : null}
							{row.pinned ? (
								<PushPin
									aria-label="Pinned"
									className="shrink-0 text-kumo-subtle"
									size={12}
									weight="fill"
								/>
							) : null}
							{detail ? (
								<Text
									as="span"
									className="min-w-0 max-w-[45%] shrink"
									data-slot="conversation-detail"
									role="label"
									tone="secondary"
									truncate
								>
									{detail}
								</Text>
							) : null}
							{row.automated ? (
								<Badge className="shrink-0" variant="secondary">
									Automated
								</Badge>
							) : null}
							{row.archived ? (
								<Text
									as="span"
									className="shrink-0"
									role="label"
									tone="secondary"
								>
									Archived
								</Text>
							) : null}
							{row.shelfNote ? (
								<Text
									as="span"
									className="shrink-0"
									role="label"
									tone="secondary"
								>
									{row.shelfNote}
								</Text>
							) : null}
							{row.needsYou ? (
								<Badge className="shrink-0" variant="warning">
									Needs you
								</Badge>
							) : null}
							{row.working ? (
								<span
									aria-label="Working"
									className="inline-flex shrink-0 text-kumo-subtle"
									role="img"
								>
									<Loader aria-hidden size={12} />
								</span>
							) : null}
							{row.markedUnread && !row.unread ? (
								<span
									aria-label="Marked unread"
									className="size-2 shrink-0 rounded-full bg-kumo-brand"
									role="img"
								/>
							) : null}
							<UnreadBadge count={row.unread ?? 0} label="unread" />
						</span>
						{row.activityLabel ? (
							<Text as="span" className="pl-7" role="label" tone="secondary">
								{row.activityLabel}
							</Text>
						) : null}
						{row.match ? (
							<Text
								as="span"
								className="line-clamp-3 whitespace-normal"
								data-slot="conversation-match"
								role="label"
								tone="secondary"
							>
								{row.match}
							</Text>
						) : null}
					</TooltipTrigger>
					<TooltipContent role="tooltip" side="right">
						{row.working ? `${label} · Working` : label}
					</TooltipContent>
				</Tooltip>
			)}
			{hasMenu && !renaming ? (
				<DropdownMenu>
					<WithTooltip
						label={germanCopy(`Actions for ${label}`, `Aktionen für ${label}`)}
					>
						<DropdownMenuTrigger
							render={
								<Button
									aria-label={germanCopy(
										`Actions for ${label}`,
										`Aktionen für ${label}`,
									)}
									className="absolute top-1/2 right-1 -translate-y-1/2 bg-transparent text-kumo-subtle opacity-0 transition-opacity hover:bg-kumo-tint group-focus-within/row:opacity-100 group-hover/row:opacity-100 group-data-[active=true]/row:opacity-100 data-[popup-open]:opacity-100 max-sm:opacity-100 coarse:opacity-100"
									disabled={disabled}
									size="icon"
									variant="ghost"
								/>
							}
						>
							<DotsThree aria-hidden size={16} weight="bold" />
						</DropdownMenuTrigger>
					</WithTooltip>
					<DropdownMenuContent align="end">
						<DropdownMenuActions commands={commands} id={row.id} />
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</>
	);
	return (
		<ContextMenu
			disabled={disabled || renaming || !hasMenu}
			onOpenChange={(open) => {
				if (open && selecting && !selected) commands.leaveSelection();
			}}
		>
			<ContextMenuTrigger
				aria-busy={row.pending || undefined}
				className="group/row relative min-w-0 rounded-lg hover:bg-kumo-tint data-[active=true]:bg-kumo-control data-[selected=true]:bg-kumo-brand/15 data-[file-drop=true]:ring-2 data-[file-drop=true]:ring-kumo-focus data-[file-drop=true]:ring-inset"
				draggable={(draggable && !renaming && canDragChats()) || undefined}
				onDragStart={(event) => {
					if (event.target === event.currentTarget)
						commands.startDrag(row.id, event.dataTransfer);
				}}
				data-active={active || undefined}
				data-conversation-id={row.id}
				data-file-drop={fileDrop.active || undefined}
				data-pending={row.pending || undefined}
				data-selected={selected || undefined}
				render={<li />}
				{...(takesFiles ? { [FILE_DROP_ROW]: "" } : null)}
				{...fileDrop.dropHandlers}
			>
				{content}
			</ContextMenuTrigger>
			<ContextMenuContent>
				<ContextMenuActions commands={commands} id={row.id} />
			</ContextMenuContent>
		</ContextMenu>
	);
}
