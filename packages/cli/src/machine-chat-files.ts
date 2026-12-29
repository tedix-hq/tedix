import { MachineChatFileLinkSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import * as z from "zod";

/** A picture or scan for one chat reply. It stays in memory and is never written to disk. */
export interface ChatTurnFile {
	name: string;
	mimeType: string;
	/** Base64, as both Claude Code and Codex take it. */
	data: string;
}

/** Reads the files a chat reply needs, each with the ticket that came with the call. */
export async function readChatFiles(
	links: unknown,
	signal?: AbortSignal,
): Promise<ChatTurnFile[]> {
	const files: ChatTurnFile[] = [];
	for (const link of z.array(MachineChatFileLinkSchema).parse(links)) {
		const response = await fetch(link.url, {
			headers: { Authorization: `Bearer ${link.ticket}` },
			redirect: "error",
			signal: AbortSignal.any([
				AbortSignal.timeout(60_000),
				...(signal ? [signal] : []),
			]),
		}).catch(() => undefined);
		const bytes = response?.ok
			? Buffer.from(
					await response.arrayBuffer().catch(() => new ArrayBuffer(0)),
				)
			: undefined;
		if (bytes?.length !== link.size)
			throw new Error(
				`${link.name} could not be read from Tedix, so nothing was asked. Try again`,
			);
		files.push({
			name: link.name,
			mimeType: link.mimeType,
			data: bytes.toString("base64"),
		});
	}
	return files;
}
