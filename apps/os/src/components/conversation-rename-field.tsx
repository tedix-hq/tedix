import "./workspace-chat-conversations.css";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";

/** A name field that saves on Enter or when focus leaves, and gives up on Escape. */
export function RenameField({
	label = "Chat name",
	title,
	maxLength,
	onSave,
	onCancel,
}: {
	label?: string;
	title: string | null;
	maxLength: number;
	onSave: (title: string) => void;
	onCancel: () => void;
}) {
	const [value, setValue] = useState(title ?? "");
	const finish = () => {
		const next = value.replace(/\s+/g, " ").trim();
		if (next && next !== title) onSave(next);
		else onCancel();
	};
	return (
		<form
			className="flex min-w-0 flex-1"
			onSubmit={(event: FormEvent) => {
				event.preventDefault();
				finish();
			}}
		>
			<Input
				aria-label={label}
				autoFocus
				className="min-w-0 flex-1"
				maxLength={maxLength}
				onBlur={finish}
				onChange={(event) => setValue(event.target.value)}
				onFocus={(event) => event.target.select()}
				onKeyDown={(event) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					onCancel();
				}}
				size="sm"
				value={value}
			/>
		</form>
	);
}

/**
 * The open conversation's name in the thread header. Someone who may change
 * the conversation clicks it to rename; `onRename` is null while they may not.
 */
export function ConversationTitle({
	title,
	fallback,
	maxLength,
	onRename,
}: {
	title: string | null;
	fallback: string;
	maxLength: number;
	onRename: ((title: string) => void) | null;
}) {
	const [editing, setEditing] = useState(false);
	if (editing && onRename)
		return (
			<RenameField
				maxLength={maxLength}
				title={title}
				onCancel={() => setEditing(false)}
				onSave={(next) => {
					onRename(next);
					setEditing(false);
				}}
			/>
		);
	if (!onRename)
		return (
			<Text as="strong" role="label" className="truncate">
				{title ?? fallback}
			</Text>
		);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						className="workspace-chat-title"
						onClick={() => setEditing(true)}
						size="sm"
						type="button"
						variant="ghost"
					/>
				}
			>
				<Text as="strong" role="label" className="truncate">
					{title ?? fallback}
				</Text>
			</TooltipTrigger>
			<TooltipContent>Rename chat</TooltipContent>
		</Tooltip>
	);
}
