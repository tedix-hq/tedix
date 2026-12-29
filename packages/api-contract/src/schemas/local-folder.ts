import { z } from "zod";
import { type LocalModelEnv, localModelUrl } from "./local-model";

/**
 * "Tedix on this Mac" only: the desktop app serves the folder a person chose
 * to the chats of its workspace. Tedix Cloud never has these values.
 */
export interface LocalFolderEnv extends LocalModelEnv {
	TEDIX_LOCAL_FOLDER_URL?: string;
	TEDIX_LOCAL_FOLDER_KEY?: string;
}

export function localFolderConfig(env: LocalFolderEnv) {
	if (
		env.ENVIRONMENT !== "development" ||
		env.TEDIX_LOCAL_DEMO_ENABLED !== "true"
	)
		return null;
	const url = localModelUrl(env.TEDIX_LOCAL_FOLDER_URL);
	const key = env.TEDIX_LOCAL_FOLDER_KEY;
	return url && key ? { url: url.href, key } : null;
}

export type LocalFolderConfig = NonNullable<
	ReturnType<typeof localFolderConfig>
>;

export const LOCAL_FOLDER_METHODS = [
	"list",
	"search",
	"read",
	"write",
	"edit",
] as const;
export type LocalFolderMethod = (typeof LOCAL_FOLDER_METHODS)[number];

/** What the desktop app answers; `info` is null for a workspace without a folder. */
export type LocalFolderRequest = { workspaceId: string } & (
	| { op: "info" }
	| { op: "open" | "show"; path: string }
	| { op: "undo"; changeId: string }
	| {
			op: LocalFolderMethod | "preview";
			chat: string;
			input: Record<string, unknown>;
	  }
);

/** A picture of the folder, or a page of a PDF, for a model that sees. */
export interface FolderPicture {
	mimeType: "image/jpeg";
	/** Base64. */
	data: string;
	note?: string;
}

/** One change a chat made to a file of the folder. */
export interface FolderChange {
	path: string;
	created: boolean;
	changeId: string;
}

/** The changed lines of a file, for the person who decides. */
export interface FolderChangePreview {
	path: string;
	created: boolean;
	/** The line `before` and `after` start at. */
	line: number;
	before: string;
	after: string;
	/** Characters of the change that did not fit. */
	left: number;
}

/** The folder answered and changed nothing. */
export class LocalFolderRefusal extends Error {}

/** Sends one request to the desktop app; its refusals are already plain words. */
export async function callLocalFolder<T>(
	config: LocalFolderConfig,
	request: LocalFolderRequest,
): Promise<T> {
	const response = await fetch(config.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${config.key}`,
		},
		body: JSON.stringify(request),
		redirect: "manual",
		signal: AbortSignal.timeout(20_000),
	}).catch(() => null);
	const answer = (await response?.json().catch(() => null)) as
		| { value: T }
		| { error: string }
		| null
		| undefined;
	if (!answer)
		throw new Error("The folder on this Mac did not answer. Try again.");
	if ("error" in answer) throw new LocalFolderRefusal(answer.error);
	return answer.value;
}

/** Files with keys and passwords: a chat asks each time, as OpenCode does. */
export function isSecretFolderFile(path: string): boolean {
	const name = path.split("/").filter(Boolean).pop()?.toLowerCase() ?? "";
	return /\.env(\.|$)/.test(name) && !name.endsWith(".env.example");
}

const CONTEXT_LINES = 3;
const EXCERPT_CHARS = 7_500;

/** The changed lines with a few around them, short enough for a card. */
export function folderChangeExcerpt(
	before: string,
	after: string,
): Pick<FolderChangePreview, "line" | "before" | "after" | "left"> {
	const old = before ? before.split("\n") : [];
	const next = after ? after.split("\n") : [];
	const shorter = Math.min(old.length, next.length);
	let start = 0;
	while (start < shorter && old[start] === next[start]) start++;
	let end = 0;
	while (
		end < shorter - start &&
		old[old.length - 1 - end] === next[next.length - 1 - end]
	)
		end++;
	const first = Math.max(0, start - CONTEXT_LINES);
	const last = Math.max(0, end - CONTEXT_LINES);
	const part = (lines: string[]) =>
		lines.slice(first, lines.length - last).join("\n");
	const oldPart = part(old);
	const nextPart = part(next);
	return {
		line: first + 1,
		before: oldPart.slice(0, EXCERPT_CHARS),
		after: nextPart.slice(0, EXCERPT_CHARS),
		left:
			Math.max(0, oldPart.length - EXCERPT_CHARS) +
			Math.max(0, nextPart.length - EXCERPT_CHARS),
	};
}

const Path = z.string().min(1).max(1_024);

/** What a person does with a file of the folder from the chat. */
export const LocalFolderActionSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("open"), workspaceId: z.uuid(), path: Path }),
	z.object({ action: z.literal("show"), workspaceId: z.uuid(), path: Path }),
	z.object({
		action: z.literal("undo"),
		workspaceId: z.uuid(),
		changeId: z.uuid(),
	}),
]);

export const LocalFolderResultSchema = z.object({
	/** The folder's name; null when this workspace has none. */
	folder: z.string().nullable(),
	/** The local models that can chat but not call tools, so not read files. */
	chatOnly: z.array(z.string()),
});

/** A task given to Tedi on this Mac: one chat of the folder's workspace. */
export const LocalTaskInputSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("start"),
		workspaceId: z.uuid(),
		/** Chosen by the caller, so a repeat starts nothing twice. */
		turnId: z.uuid(),
		chatId: z.uuid(),
		text: z.string().trim().min(1).max(12_000),
	}),
	z.object({
		action: z.literal("stop"),
		workspaceId: z.uuid(),
		turnId: z.uuid(),
	}),
]);

export const LocalTaskReadInputSchema = z.object({
	workspaceId: z.uuid(),
	turnId: z.uuid(),
	/** Only steps after this place in the chat. */
	after: z.coerce.number().int().nonnegative().optional(),
});

export const LocalTaskResultSchema = z.object({
	status: z.enum(["running", "finished", "failed", "cancelled", "waiting"]),
	reply: z.string().nullable(),
	error: z.string().nullable(),
	/** What the chat waits for the person to approve. */
	approvals: z.number().int().nonnegative(),
	/** Whether an approved or automatic change went through, or one was denied. */
	changed: z.boolean(),
	denied: z.boolean(),
	steps: z.array(z.string()),
	/** Where the next read goes on, as its `after`. */
	next: z.number().int(),
});
export type LocalTaskResult = z.infer<typeof LocalTaskResultSchema>;

/** The chat that does a task, as its Attempt's metadata names it. */
export const LocalTaskChatSchema = z.object({
	workspaceId: z.uuid(),
	chatId: z.uuid(),
	turnId: z.uuid(),
});
export type LocalTaskChat = z.infer<typeof LocalTaskChatSchema>;
