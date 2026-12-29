/** Pure serializer: a Home conversation to a Markdown transcript. */
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";

type ExportMessage = Pick<
	HomeMessage,
	"id" | "role" | "content" | "createdAt"
> & {
	attachments?: readonly { fileName: string }[];
	/** Who wrote it, where that is not simply you or the assistant. */
	author?: string;
};

const ROLE_LABEL: Record<string, string> = {
	user: "You",
	assistant: "Assistant",
	system: "System",
};

/** A safe `.md` file name from a conversation title. */
export function conversationMarkdownFilename(title: string): string {
	const base = title
		.normalize("NFKC")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters
		.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/^[\s.]+|[\s.]+$/g, "")
		.slice(0, 80)
		.replace(/[\s.]+$/, "");
	return `${base || "conversation"}.md`;
}

/**
 * Messages are ordered by creation time (ties keep input order). Tool and run
 * steps are not part of the message rows, so they are omitted. An attachment
 * is listed by file name only, so an attachment-only message still shows up.
 */
export function conversationToMarkdown(
	title: string,
	messages: readonly ExportMessage[],
	truncationNote?: string,
): string {
	const ordered = messages
		.map((message, index) => ({ message, index }))
		.sort(
			(a, b) =>
				Date.parse(a.message.createdAt) - Date.parse(b.message.createdAt) ||
				a.index - b.index,
		)
		.map(({ message }) => message);
	const lines = [`# ${title.replace(/\s+/g, " ").trim() || "Chat"}`, ""];
	if (truncationNote) lines.push(truncationNote, "");
	const first = ordered[0];
	if (first) {
		lines.push(
			`Started ${first.createdAt} · ${ordered.length} message${ordered.length === 1 ? "" : "s"}`,
			"",
		);
	}
	for (const message of ordered) {
		lines.push(
			`## ${message.author ?? ROLE_LABEL[message.role] ?? message.role} · ${message.createdAt}`,
			"",
		);
		const text = message.content.trim();
		if (text) lines.push(text, "");
		const names = (message.attachments ?? []).map((a) => a.fileName);
		if (names.length > 0) {
			lines.push(`Attachments: ${names.join(", ")}`, "");
		}
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

/** Blob and anchor download, as the blueprint package export does. */
export function downloadMarkdownFile(filename: string, markdown: string) {
	const url = URL.createObjectURL(
		new Blob([markdown], { type: "text/markdown;charset=utf-8" }),
	);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	anchor.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
