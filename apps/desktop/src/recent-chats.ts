import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { CHAT_IMPORT_MAX_EXPORT_BYTES } from "@tedix/api-contract/schemas/chat-import";
import { readLocalChat } from "@tedix/api-contract/utils/local-chat-import";

const SHOWN_PER_SOURCE = 6;
const SCANNED_PER_SOURCE = 24;

async function sessions(root: string, levels: RegExp[], filename: RegExp) {
	const files: { path: string; time: number }[] = [];
	async function visit(dir: string, depth: number) {
		if ((await realpath(dir).catch(() => null)) !== dir) return;
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		const level = levels[depth];
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (level) {
				if (entry.isDirectory() && level.test(entry.name))
					await visit(path, depth + 1);
			} else if (entry.isFile() && filename.test(entry.name)) {
				const info = await lstat(path).catch(() => null);
				if (info?.isFile() && info.size <= CHAT_IMPORT_MAX_EXPORT_BYTES)
					files.push({ path, time: info.mtimeMs });
			}
		}
	}
	await visit(root, 0);
	return files.sort((a, b) => b.time - a.time);
}

async function preview(path: string) {
	if ((await realpath(path)) !== path) return;
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const info = await file.stat();
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			info.size > CHAT_IMPORT_MAX_EXPORT_BYTES
		)
			return;
		const buffer = Buffer.alloc(info.size);
		const { bytesRead } = await file.read(buffer);
		if (bytesRead === info.size) return readLocalChat(buffer.toString("utf8"));
	} finally {
		await file.close();
	}
}

export async function recentChats(home: string) {
	const base = await realpath(home);
	const sources = await Promise.all([
		sessions(
			join(base, ".claude", "projects"),
			[/^[^.]/],
			/^[\da-f-]{36}\.jsonl$/i,
		),
		sessions(
			join(base, ".codex", "sessions"),
			[/^\d{4}$/, /^\d{2}$/, /^\d{2}$/],
			/^rollout-.*\.jsonl$/,
		),
	]);
	const chats = [];
	for (const files of sources) {
		let shown = 0;
		for (const file of files.slice(0, SCANNED_PER_SOURCE)) {
			// A live session may still be writing its last line.
			const chat = await preview(file.path).catch(() => undefined);
			if (!chat) continue;
			chats.push({ time: file.time, chat });
			if (++shown === SHOWN_PER_SOURCE) break;
		}
	}
	return chats.sort((a, b) => b.time - a.time);
}
