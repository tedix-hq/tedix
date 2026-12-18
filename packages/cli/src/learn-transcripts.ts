import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type TranscriptRow = Record<string, any>;

export interface TranscriptFile {
	harness: "claude-code" | "codex";
	path: string;
	/** A sub-agent transcript (`<session>/subagents/agent-*.jsonl`). */
	subagent: boolean;
	bytes: number;
	mtimeMs: number;
}

const MAX_LINE = 4 * 1024 * 1024;

function walk(directory: string, depth: number, out: string[]) {
	if (!existsSync(directory)) return;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory() && depth > 0) walk(path, depth - 1, out);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
	}
}

/** Every Claude Code and Codex transcript on this machine, sub-agents included. */
export function transcriptFiles(home = homedir()): TranscriptFile[] {
	const out: TranscriptFile[] = [];
	const add = (harness: TranscriptFile["harness"], paths: string[]) => {
		for (const path of paths) {
			try {
				const stat = statSync(path);
				out.push({
					harness,
					path,
					subagent: path.includes("/subagents/"),
					bytes: stat.size,
					mtimeMs: stat.mtimeMs,
				});
			} catch {
				/* Removed while listing. */
			}
		}
	};
	const claude: string[] = [];
	walk(join(home, ".claude", "projects"), 3, claude);
	add("claude-code", claude);
	const codex: string[] = [];
	walk(join(home, ".codex", "sessions"), 4, codex);
	walk(join(home, ".codex", "archived_sessions"), 0, codex);
	add("codex", codex);
	return out;
}

/** Rows of a transcript, streamed; a line too large to be a turn is skipped. */
export async function* streamRows(path: string): AsyncGenerator<TranscriptRow> {
	const lines = createInterface({
		input: createReadStream(path, { encoding: "utf8" }),
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	for await (const line of lines) {
		if (!line || line.length > MAX_LINE) continue;
		try {
			const value = JSON.parse(line);
			if (value && typeof value === "object") yield value;
		} catch {
			/* A torn final line of a live session. */
		}
	}
}
