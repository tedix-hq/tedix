import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { PopoverContent, PopoverRoot } from "@/components/kumo/popover";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import { skillPickerTrigger } from "@/lib/chat-skill-picker";
import type { ComposerField } from "./composer-input-controls";

type CommandTrigger = {
	/** `skill` names a skill for the agent; `expand` writes its text here. */
	kind: "mention" | "skill" | "expand";
	query: string;
	start: number;
	end: number;
};

export type ChatMentionChoice = {
	id: string;
	/** The chat's title. */
	name: string;
	workspaceId: string;
	workspaceName: string;
};

export type ChatMentionFile = {
	id: string;
	/** The file's title. */
	name: string;
	kind: OsOutputKind;
	folderPath?: string | null;
	updatedAt: string;
};

/** Best match first: the name's start, then a word's start, then any part. */
function nameRank(name: string, text: string) {
	const lower = name.toLowerCase();
	const at = lower.indexOf(text);
	if (at <= 0) return at;
	return lower
		.split(/[^\p{L}\p{M}\p{N}]+/u)
		.some((word) => word.startsWith(text))
		? 1
		: 2;
}

function matchingFiles(files: readonly ChatMentionFile[], text: string) {
	return files
		.map((file) => ({ file, rank: nameRank(file.name, text) }))
		.filter((match) => match.rank >= 0)
		.sort(
			(a, b) =>
				a.rank - b.rank ||
				Date.parse(b.file.updatedAt) - Date.parse(a.file.updatedAt),
		)
		.map(({ file }) => file);
}

export function chatMentionMatches(
	query: string,
	tedis: readonly { id: string; name: string }[],
	people: readonly {
		id: string;
		name: string;
		email?: string;
		preferred?: boolean;
	}[],
	chats: readonly ChatMentionChoice[] = [],
	projects: readonly { id: string; name: string }[] = [],
	models: readonly { id: string; name: string }[] = [],
	files: readonly ChatMentionFile[] = [],
) {
	const prefix = query.toLowerCase();
	const named = <
		T extends { name: string; email?: string; preferred?: boolean },
	>(
		recipients: readonly T[],
	) =>
		recipients
			.map((recipient) => {
				const rank = nameRank(recipient.name, prefix);
				// The start of an address counts like the start of a last name.
				return {
					recipient,
					rank:
						(rank < 0 || rank > 1) &&
						recipient.email?.split("@")[0]!.toLowerCase().startsWith(prefix)
							? 1
							: rank,
				};
			})
			.filter(({ rank }) => rank >= 0)
			.map(({ recipient, rank }) => ({
				recipient,
				rank: recipient.preferred ? rank - 3 : rank,
			}))
			.sort((a, b) => a.rank - b.rank)
			.slice(0, 6);
	const namedTedis = named(tedis);
	const namedPeople = named(people);
	const tediCount = Math.min(
		namedTedis.length,
		6 - Math.min(3, namedPeople.length),
	);
	const recipients = [
		...namedTedis.slice(0, tediCount).map(({ recipient, rank }) => ({
			rank,
			choice: { ...recipient, kind: "tedi" as const },
		})),
		...namedPeople
			.slice(0, 6 - tediCount)
			.map(({ recipient: { id, name }, rank }) => ({
				rank,
				choice: { id, name, kind: "person" as const },
			})),
	].sort((a, b) => a.rank - b.rank);
	// Any part of a title finds it.
	const titled = <T extends { name: string }>(items: readonly T[]) =>
		items.filter(({ name }) => name.toLowerCase().includes(prefix));
	return [
		...recipients.map(({ choice }) => choice),
		...matchingFiles(files, prefix)
			.slice(0, 5)
			.map((file) => ({ ...file, fileKind: file.kind, kind: "file" as const })),
		...titled(chats)
			.slice(0, 5)
			.map((chat) => ({ ...chat, kind: "chat" as const })),
		...titled(projects)
			.slice(0, 3)
			.map((project) => ({ ...project, kind: "project" as const })),
		...titled(models)
			.slice(0, 3)
			.map((model) => ({ ...model, kind: "model" as const })),
	];
}

export function insertChatMention(
	draft: string,
	trigger: CommandTrigger,
	name: string,
	mark = "@",
) {
	const mention = `${mark}${name}`;
	const after = draft.slice(trigger.end);
	const existingSpace = /^\s/.test(after);
	const needsSpace = !existingSpace && !/^[.,!?;:)]/.test(after);
	const end = trigger.start + mention.length;
	return {
		draft:
			draft.slice(0, trigger.start) + mention + (needsSpace ? " " : "") + after,
		end,
		caret: end + (existingSpace || needsSpace ? 1 : 0),
	};
}

export function workspaceChatCommand(
	draft: string,
	caret: number,
): CommandTrigger | null {
	const before = draft.slice(0, caret);
	const after = draft.slice(caret);
	const mention = /(?:^|\s)@([^\s@]*)$/u.exec(before);
	if (mention) {
		const query = mention[1]!;
		const tail = /^[\p{L}\p{M}\p{N}_-]*/u.exec(after)?.[0] ?? "";
		return {
			kind: "mention",
			query,
			start: caret - query.length - 1,
			end: caret + tail.length,
		};
	}
	// `$` and `:` find a skill anywhere in a line; an amount or a time does not.
	const skill = /(?:^|\s)(?:\$([a-z][a-z0-9-]*)?|:([a-z][a-z0-9-]*))$/.exec(
		before,
	);
	if (skill) {
		const query = skill[1] ?? skill[2] ?? "";
		const tail = /^[a-z0-9-]*/.exec(after)?.[0] ?? "";
		return {
			kind: skill[2] === undefined ? "skill" : "expand",
			query,
			start: caret - query.length - 1,
			end: caret + tail.length,
		};
	}
	const start = before.lastIndexOf("\n") + 1;
	const query = skillPickerTrigger(before.slice(start));
	const lineTail = after.split("\n", 1)[0]!;
	return query !== null && /^[a-z0-9-]*$/.test(lineTail)
		? { kind: "skill", query, start, end: caret + lineTail.length }
		: null;
}

function commandCaretRect(input: ComposerField, offset: number): DOMRect {
	return (
		input.caretRect?.(offset) ?? caretRect(input as HTMLTextAreaElement, offset)
	);
}

// A textarea has no DOM range for its value. Mirror its wrapping and measure
// a marker between the text before and after the caret.
function caretRect(input: HTMLTextAreaElement, offset: number): DOMRect {
	const style = getComputedStyle(input);
	const mirror = document.createElement("div");
	for (const property of [
		"direction",
		"font",
		"letter-spacing",
		"line-height",
		"padding",
		"tab-size",
		"text-align",
		"text-indent",
		"text-transform",
		"word-break",
		"word-spacing",
	])
		mirror.style.setProperty(property, style.getPropertyValue(property));
	Object.assign(mirror.style, {
		position: "fixed",
		left: "0",
		top: "0",
		visibility: "hidden",
		whiteSpace: "pre-wrap",
		overflowWrap: "break-word",
		boxSizing: "border-box",
		width: `${input.clientWidth}px`,
		margin: "0",
		border: "0",
	});
	const marker = document.createElement("span");
	marker.textContent = input.value.slice(offset) || "\u200b";
	mirror.append(input.value.slice(0, offset), marker);
	document.body.append(mirror);
	const range = document.createRange();
	range.setStart(marker.firstChild!, 0);
	range.collapse(true);
	const point =
		range.getBoundingClientRect?.() ?? marker.getBoundingClientRect();
	const origin = input.getBoundingClientRect();
	mirror.remove();
	return new DOMRect(
		Math.max(
			origin.left,
			Math.min(
				origin.right,
				origin.left + input.clientLeft + point.left - input.scrollLeft,
			),
		),
		Math.max(
			origin.top,
			Math.min(
				origin.bottom,
				origin.top + input.clientTop + point.top - input.scrollTop,
			),
		),
		0,
		point.height || Number.parseFloat(style.lineHeight) || 16,
	);
}

export type WorkspaceChatCommandItem = {
	id: string;
	title: string;
	detail?: string | null;
	summary?: string | null;
	icon?: ReactNode;
};

export function WorkspaceChatCommandMenu({
	input,
	caret,
	draft,
	scrollTop,
	kind,
	listId,
	label = "Skills",
	items,
	activeIndex,
	loading,
	error,
	onDismiss,
	onRetry,
	onHighlight,
	onSelect,
}: {
	input: ComposerField;
	caret: number;
	draft: string;
	scrollTop: number;
	kind: CommandTrigger["kind"];
	listId: string;
	/** Names the list of a skill trigger. */
	label?: string;
	items: readonly WorkspaceChatCommandItem[];
	activeIndex: number;
	loading: boolean;
	error: boolean;
	onDismiss: () => void;
	onRetry: () => void;
	onHighlight: (index: number) => void;
	onSelect: (index: number) => void;
}) {
	const anchor = useMemo(
		() => ({
			contextElement: input,
			getBoundingClientRect: () => commandCaretRect(input, caret),
		}),
		[input, caret, draft, scrollTop],
	);
	const list = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		list.current?.children[activeIndex]?.scrollIntoView?.({ block: "nearest" });
	}, [activeIndex]);
	return (
		<PopoverRoot
			open
			modal={false}
			onOpenChange={(open, details) => {
				if (open) return;
				if (
					details.reason === "outside-press" &&
					details.event.target === input
				) {
					details.cancel();
					return;
				}
				onDismiss();
			}}
		>
			<PopoverContent
				anchor={anchor}
				side="top"
				align="start"
				initialFocus={false}
				finalFocus={false}
				className="w-72 p-1"
			>
				<div
					data-workspace-chat-command-menu=""
					data-slot={kind === "mention" ? undefined : "skill-picker"}
				>
					{error ? (
						<div
							role="alert"
							className="flex items-center justify-between gap-2 p-2"
						>
							Couldn't load skills.
							<Button
								type="button"
								size="xs"
								variant="outline"
								onClick={onRetry}
							>
								Try again
							</Button>
						</div>
					) : loading ? (
						<div
							role="status"
							aria-label="Loading skills"
							className="space-y-3 px-2 py-3"
						>
							<Skeleton aria-hidden="true" className="h-5 w-3/4" />
							<Skeleton aria-hidden="true" className="h-5 w-2/3" />
							<Skeleton aria-hidden="true" className="h-5 w-4/5" />
						</div>
					) : (
						<div
							id={listId}
							ref={list}
							className="coarse:max-h-60 coarse:overflow-y-auto"
							role="listbox"
							aria-label={kind === "mention" ? "Mention" : label}
						>
							{items.map((item, index) => (
								<div
									aria-selected={index === activeIndex}
									className={`cursor-pointer rounded-md px-2 py-1.5 ${index === activeIndex ? "bg-kumo-tint" : ""}`}
									id={`${listId}-option-${index}`}
									key={item.id}
									role="option"
									onMouseDown={(event) => event.preventDefault()}
									onMouseEnter={() => onHighlight(index)}
									onClick={() => onSelect(index)}
								>
									<div className="flex flex-wrap items-baseline gap-x-2">
										<span className="flex min-w-0 items-baseline gap-1.5 font-medium wrap-anywhere">
											{item.icon}
											{item.title}
										</span>
										{item.detail ? (
											<Text as="span" role="caption" tone="secondary">
												{item.detail}
											</Text>
										) : null}
									</div>
									{item.summary ? (
										<div className="truncate text-kumo-subtle type-tedix-caption">
											{item.summary}
										</div>
									) : null}
								</div>
							))}
						</div>
					)}
				</div>
			</PopoverContent>
		</PopoverRoot>
	);
}
