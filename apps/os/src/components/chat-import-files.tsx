import {
	CHAT_IMPORT_MAX_MESSAGE_FILES,
	type ChatImportFile,
} from "@tedix/api-contract/schemas/chat-import";
import { WORKSPACE_FILE_MAX_BYTES } from "@tedix/api-contract/schemas/workspace-files";
import { useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { formatBytes } from "@/lib/format";

/** A file the export names; its content has to come from the person. */
export type MissingImportFile = {
	/** Unique in the preview: the message and the file in it. */
	key: string;
	/** Files with the same message share its limit. */
	messageKey: string;
	excerpt: string;
	file: ChatImportFile;
};

/** Lists files an export doesn't contain and takes the ones a person picks. */
export function ChatImportFiles({
	missing,
	chosen,
	disabled,
	onChoose,
}: {
	missing: MissingImportFile[];
	chosen: ReadonlyMap<string, File>;
	disabled: boolean;
	onChoose: (key: string, file: File | null) => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	const target = useRef<MissingImportFile | null>(null);
	const [problem, setProblem] = useState("");
	if (!missing.length) return null;

	function choose(entry: MissingImportFile, file: File) {
		const others = missing.filter(
			({ key, messageKey }) =>
				key !== entry.key && messageKey === entry.messageKey && chosen.has(key),
		);
		if (file.size < 1 || file.size > WORKSPACE_FILE_MAX_BYTES)
			setProblem("Choose a file between 1 byte and 200 MiB.");
		else if (others.length >= CHAT_IMPORT_MAX_MESSAGE_FILES)
			setProblem(
				`Messages are limited to ${CHAT_IMPORT_MAX_MESSAGE_FILES} attachments.`,
			);
		else {
			setProblem("");
			onChoose(entry.key, file);
		}
	}

	return (
		<div className="flex flex-col gap-2">
			<Text role="label">
				{missing.length === 1
					? "1 file is not in the export"
					: `${missing.length} files are not in the export`}
			</Text>
			<Text role="caption" tone="secondary">
				Choose the files you want in the chat. Tedix never looks for them
				itself. You can add the others later.
			</Text>
			<input
				ref={input}
				type="file"
				hidden
				aria-label="File for an imported message"
				onChange={(event) => {
					const file = event.currentTarget.files?.[0];
					event.currentTarget.value = "";
					if (file && target.current) choose(target.current, file);
				}}
			/>
			<ul aria-label="Missing files" className="m-0 grid list-none gap-2 p-0">
				{missing.map((entry) => {
					const picked = chosen.get(entry.key);
					const { name, size } = entry.file;
					return (
						<li
							key={entry.key}
							className="flex flex-wrap items-center justify-between gap-2"
						>
							<div className="min-w-0 flex-1 break-words">
								<Text role="body">
									{name}
									{size === undefined ? "" : ` (${formatBytes(size)})`}
								</Text>
								{entry.excerpt && (
									<Text role="caption" tone="secondary">
										In “{entry.excerpt}”
									</Text>
								)}
								{picked && (
									<Text role="caption">
										Chosen: {picked.name}
										{size !== undefined && size !== picked.size
											? `. Its size differs from the original (${formatBytes(picked.size)}).`
											: ""}
									</Text>
								)}
							</div>
							<Button
								variant="secondary"
								size="sm"
								disabled={disabled}
								aria-label={
									picked ? `Remove ${picked.name}` : `Choose file for ${name}`
								}
								onClick={() => {
									if (picked) return onChoose(entry.key, null);
									target.current = entry;
									input.current?.click();
								}}
							>
								{picked ? "Remove" : "Choose file"}
							</Button>
						</li>
					);
				})}
			</ul>
			{problem && (
				<p role="alert" className="text-kumo-danger type-tedix-body">
					{problem}
				</p>
			)}
		</div>
	);
}
