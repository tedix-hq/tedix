import { BookmarkSimple, X } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import {
	readStash,
	STASH_LIMIT,
	type StashedDraft,
	writeStash,
} from "@/lib/composer-stash";
import {
	mergeComposerFiles,
	type useComposerAttachments,
} from "./composer-attachments";
import { CHAT_FILE_LIMIT } from "./workspace-chat-upload-hooks";

/** The stash of one workspace and what the stash shortcut does in the box. */
export function useComposerStash({
	workspaceId,
	draft,
	setDraft,
	attachments,
	onStashed,
}: {
	workspaceId: string;
	draft: string;
	setDraft: (next: string | ((text: string) => string)) => void;
	attachments: ReturnType<typeof useComposerAttachments>;
	/** The draft was set aside, with what waited beside it. */
	onStashed?: () => void;
}) {
	const [open, setOpen] = useState(false);
	// Storage is read on each render, so another tab's stash shows too.
	const entries = readStash(workspaceId);
	const [, setRevision] = useState(0);
	const save = (next: StashedDraft[]) => {
		if (!writeStash(workspaceId, next)) {
			toast.error("This browser could not save the stash.");
			return false;
		}
		setRevision((value) => value + 1);
		return true;
	};
	const restore = (entry: StashedDraft) => {
		const { selected, setSelected } = attachments;
		if (
			mergeComposerFiles([...selected, ...entry.files]).length <
			new Set([...selected, ...entry.files].map((file) => file.outputId)).size
		) {
			toast.error(
				`Messages are limited to ${CHAT_FILE_LIMIT} attachments. Remove some, then restore.`,
			);
			return;
		}
		if (!save(readStash(workspaceId).filter(({ id }) => id !== entry.id)))
			return;
		setDraft((current) =>
			current.trim() ? `${current}\n\n${entry.text}` : entry.text,
		);
		setSelected((files) => mergeComposerFiles([...files, ...entry.files]));
		setOpen(false);
	};
	/** Cmd or Ctrl+S: set the draft aside, or bring one back to an empty box. */
	const shortcut = () => {
		const { selected, setSelected, uploads, uploadingHeld } = attachments;
		if (uploads.busy || uploadingHeld) {
			toast.error("Wait for the files to upload, then stash.");
			return;
		}
		if (selected.some((file) => file.held)) {
			toast.error(
				"Files from a browser tab upload only when you send. Remove them to stash.",
			);
			return;
		}
		const stored = readStash(workspaceId);
		if (!draft.trim() && !selected.length) {
			if (stored.length === 1) restore(stored[0]!);
			else if (stored.length) setOpen(true);
			return;
		}
		if (stored.length >= STASH_LIMIT) {
			toast.error(`The stash holds ${STASH_LIMIT} drafts. Delete one first.`);
			return;
		}
		const entry: StashedDraft = {
			id: crypto.randomUUID(),
			text: draft,
			files: selected.map(({ outputId, title, mimeType, chatOnly }) => ({
				outputId,
				title,
				mimeType,
				chatOnly,
			})),
		};
		if (!save([entry, ...stored])) return;
		setDraft("");
		onStashed?.();
		setSelected(() => []);
		uploads.setNotice(null);
	};
	return {
		entries,
		open,
		setOpen,
		shortcut,
		restore,
		remove: (id: string) =>
			save(readStash(workspaceId).filter((entry) => entry.id !== id)),
	};
}

function label({ text, files }: StashedDraft) {
	const line = text.replace(/\s+/g, " ").trim();
	if (line) return line.length > 60 ? `${line.slice(0, 60)}…` : line;
	return files.map((file) => file.title).join(", ");
}

/** The stashed drafts of this workspace; absent while there are none. */
export function ComposerStashMenu({
	stash,
}: {
	stash: ReturnType<typeof useComposerStash>;
}) {
	const { entries, open, setOpen } = stash;
	if (!entries.length) return null;
	return (
		<DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenuTrigger
				render={
					<Button
						type="button"
						size="sm"
						variant="ghost"
						className="text-kumo-subtle"
						aria-label={`Stashed drafts: ${entries.length}`}
						title="Stashed drafts"
					>
						<BookmarkSimple aria-hidden />
						{entries.length}
					</Button>
				}
			/>
			<DropdownMenuContent>
				{entries.map((entry) => (
					<div key={entry.id} className="flex items-center gap-1">
						<DropdownMenuItem
							className="min-w-0 max-w-80 flex-1"
							onClick={() => stash.restore(entry)}
						>
							<span className="truncate">{label(entry)}</span>
							{entry.files.length ? (
								<span className="type-tedix-caption text-kumo-subtle">
									{entry.files.length}{" "}
									{entry.files.length === 1 ? "file" : "files"}
								</span>
							) : null}
						</DropdownMenuItem>
						<DropdownMenuItem
							aria-label={`Delete stashed draft: ${label(entry)}`}
							closeOnClick={false}
							onClick={() => stash.remove(entry.id)}
						>
							<X aria-hidden />
						</DropdownMenuItem>
					</div>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
