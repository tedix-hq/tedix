import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { RepositoryReadError } from "./repository-read-client";

export const SEARCH_FILES = 20;
export const SEARCH_FRAGMENTS_PER_FILE = 3;
export const SEARCH_FRAGMENT_CHARS = 400;
export const FILE_LINES = 400;
export const FILE_LINE_CHARS = 500;
export const FILE_CHARS = 40_000;
export const DIRECTORY_ENTRIES = 200;
export const SUBJECT_CHARS = 200;
export const MESSAGE_CHARS = 4_000;
export const COMMIT_FILES = 100;
export const DIFF_FILE_CHARS = 6_000;
export const DIFF_CHARS = 30_000;

export const clip = (text: string, max: number) =>
	text.length > max ? `${text.slice(0, max)}…` : text;

export const fenced = (text: string) => wrapUntrustedInput(text, "repository");

function workItemTrailer(message: string): string | null {
	const found = [
		...message.matchAll(
			/^Work-Item:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/gim,
		),
	].at(-1);
	return found ? found[1]!.toLowerCase() : null;
}

interface CommitJson {
	sha: string;
	commit: {
		message: string;
		author: { name?: string; date?: string } | null;
	};
	stats?: { additions: number; deletions: number };
	files?: {
		filename: string;
		status: string;
		additions: number;
		deletions: number;
		patch?: string;
	}[];
}

type RepositoryPath = { repository: string; ref: string; path: string };

export function formatCodeSearch(body: unknown, repository: string) {
	const result = body as {
		total_count?: number;
		incomplete_results?: boolean;
		items?: {
			path: string;
			repository?: { full_name?: string };
			text_matches?: { property?: string; fragment?: string }[];
		}[];
	};
	const files = (result.items ?? [])
		// Belt and braces: a result from any other repository is dropped.
		.filter(
			(item) =>
				item.repository?.full_name?.toLowerCase() === repository.toLowerCase(),
		)
		.slice(0, SEARCH_FILES)
		.map((item) => ({
			path: clip(item.path, 500),
			excerpts: (item.text_matches ?? [])
				.filter((match) => match.property === "content")
				.slice(0, SEARCH_FRAGMENTS_PER_FILE)
				.map((match) =>
					fenced(clip(match.fragment ?? "", SEARCH_FRAGMENT_CHARS)),
				),
		}));
	const total = result.total_count ?? files.length;
	return {
		kind: "repository_code_search" as const,
		repository,
		totalMatches: total,
		truncated: total > files.length || result.incomplete_results === true,
		files,
	};
}

export function formatRepositoryFolder(entries: unknown, base: RepositoryPath) {
	if (!Array.isArray(entries))
		throw new RepositoryReadError("That path is not a text file or a folder.");
	return {
		kind: "repository_folder" as const,
		...base,
		truncated: entries.length > DIRECTORY_ENTRIES,
		entries: entries
			.slice(0, DIRECTORY_ENTRIES)
			.map((entry: { name?: unknown; type?: unknown }) => ({
				name: clip(String(entry.name ?? ""), 300),
				type: entry.type === "dir" ? "folder" : "file",
			})),
	};
}

export function formatRepositoryFile(
	body: { text: string; truncated: boolean },
	base: RepositoryPath,
	startLine: number | undefined,
	endLine: number | undefined,
) {
	if (body.text.slice(0, 8_000).includes("\u0000"))
		throw new RepositoryReadError("That file is not text, so it is not shown.");
	const lines = body.text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const first = startLine ?? 1;
	if (first > Math.max(lines.length, 1))
		throw new RepositoryReadError(
			`The file has ${lines.length} lines${body.truncated ? " in the part that can be read" : ""}.`,
		);
	const wantedLast = Math.min(
		endLine ?? first + FILE_LINES - 1,
		first + FILE_LINES - 1,
		lines.length,
	);
	if (wantedLast < first && lines.length > 0)
		throw new RepositoryReadError("endLine must not be before startLine.");
	const shown: string[] = [];
	let chars = 0;
	let last = first - 1;
	for (let n = first; n <= wantedLast; n++) {
		const line = `${n}: ${clip(lines[n - 1]!, FILE_LINE_CHARS)}`;
		if (chars + line.length > FILE_CHARS && shown.length > 0) break;
		shown.push(line);
		chars += line.length + 1;
		last = n;
	}
	return {
		kind: "repository_file" as const,
		...base,
		startLine: first,
		endLine: last,
		// Unknown when only the first part of a large file was read.
		totalLines: body.truncated ? null : lines.length,
		truncated: body.truncated || last < lines.length,
		text: fenced(shown.join("\n")),
	};
}

export function formatCommitList(
	body: unknown,
	count: number,
	repository: string,
	ref: string | undefined,
) {
	const commits = (body as CommitJson[]).slice(0, count).map((commit) => ({
		sha: commit.sha,
		subject: fenced(
			clip(commit.commit.message.split("\n")[0] ?? "", SUBJECT_CHARS),
		),
		author: clip(commit.commit.author?.name ?? "", 100),
		authoredAt: commit.commit.author?.date ?? null,
		workItemId: workItemTrailer(commit.commit.message),
	}));
	return {
		kind: "repository_commits" as const,
		repository,
		ref: ref ?? "default branch",
		commits,
	};
}

export function formatCommit(body: unknown, repository: string) {
	const commit = body as CommitJson;
	const all = commit.files ?? [];
	let diff = "";
	let diffTruncated = false;
	for (const file of all) {
		if (!file.patch) continue;
		const part = `--- ${file.filename}\n${clip(file.patch, DIFF_FILE_CHARS)}\n`;
		if (file.patch.length > DIFF_FILE_CHARS) diffTruncated = true;
		if (diff.length + part.length > DIFF_CHARS) {
			diffTruncated = true;
			break;
		}
		diff += part;
	}
	return {
		kind: "repository_commit" as const,
		repository,
		sha: commit.sha,
		author: clip(commit.commit.author?.name ?? "", 100),
		authoredAt: commit.commit.author?.date ?? null,
		workItemId: workItemTrailer(commit.commit.message),
		message: fenced(clip(commit.commit.message, MESSAGE_CHARS)),
		linesAdded: commit.stats?.additions ?? null,
		linesRemoved: commit.stats?.deletions ?? null,
		filesTruncated: all.length > COMMIT_FILES,
		files: all.slice(0, COMMIT_FILES).map((file) => ({
			path: clip(file.filename, 500),
			status: file.status,
			linesAdded: file.additions,
			linesRemoved: file.deletions,
		})),
		diffTruncated,
		diff: fenced(diff),
	};
}
