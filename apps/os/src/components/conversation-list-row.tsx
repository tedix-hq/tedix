import { DotsThree, PencilSimple, PushPin } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { RenameField } from "@/components/conversation-rename-field";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	WithTooltip,
} from "@/components/kumo/tooltip";
import { UnreadBadge } from "@/components/unread-badge";
import { cn } from "@/lib/utils";

export type ConversationAction = {
	label: string;
	icon: ReactNode;
	onSelect: () => void;
	destructive?: boolean;
	disabled?: boolean;
	title?: string;
};

export type ConversationListRow = {
	id: string;
	title: string;
	workspaceId?: string | null;
	/** When someone last wrote in it; it files the row under a day. */
	at: string;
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
	/** False leaves Rename out of this row's menu. */
	renamable?: boolean;
	/** Menu entries after Rename. None and not renamable: no menu. */
	actions?: ConversationAction[];
};

export function ConversationRowView({
	row,
	active,
	disabled,
	renaming,
	maxLength,
	onSelect,
	onStartRename,
	onRename,
	onCancelRename,
}: {
	row: ConversationListRow;
	active: boolean;
	disabled: boolean;
	renaming: boolean;
	maxLength: number;
	onSelect: () => void;
	onStartRename: (() => void) | null;
	onRename: (title: string) => void;
	onCancelRename: () => void;
}) {
	const actions = row.actions ?? [];
	const hasMenu = !!onStartRename || actions.length > 0;
	const detail = row.working && row.step ? row.step : row.answeredBy;
	return (
		<li
			aria-busy={row.pending || undefined}
			className="group/row relative min-w-0 rounded-lg hover:bg-kumo-tint data-[active=true]:bg-kumo-control"
			data-active={active || undefined}
			data-conversation-id={row.id}
			data-pending={row.pending || undefined}
		>
			{renaming ? (
				<div className="flex min-w-0 px-1 py-1">
					<RenameField
						maxLength={maxLength}
						onCancel={onCancelRename}
						onSave={onRename}
						title={row.title}
					/>
				</div>
			) : (
				<Tooltip>
					<TooltipTrigger
						render={
							<Button
								aria-current={active ? "true" : undefined}
								className={cn(
									"min-h-9 w-full min-w-0 justify-start gap-2 rounded-lg bg-transparent px-3 text-left font-normal! max-sm:min-h-11 coarse:min-h-11 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:ring-inset",
									hasMenu && "pr-10",
									row.match && "flex-col items-stretch gap-1 py-2",
								)}
								multiline={!!row.match}
								onClick={onSelect}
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
						{row.working ? `${row.title} · Working` : row.title}
					</TooltipContent>
				</Tooltip>
			)}
			{hasMenu && !renaming ? (
				<DropdownMenu>
					<WithTooltip label={`Actions for ${row.title}`}>
						<DropdownMenuTrigger
							render={
								<Button
									aria-label={`Actions for ${row.title}`}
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
						{onStartRename ? (
							<DropdownMenuItem onClick={onStartRename}>
								<PencilSimple aria-hidden size={14} />
								Rename
							</DropdownMenuItem>
						) : null}
						{actions.map((action) => (
							<DropdownMenuItem
								disabled={action.disabled}
								key={action.label}
								onClick={action.onSelect}
								title={action.title}
								variant={action.destructive ? "destructive" : undefined}
							>
								{action.icon}
								{action.label}
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</li>
	);
}
