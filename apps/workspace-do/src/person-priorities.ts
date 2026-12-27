import type { Message } from "@earendil-works/pi-ai";
import {
	CURRENT_PRIORITIES_MAX_CHARS,
	CURRENT_PRIORITIES_NAMESPACE,
	type CurrentPriorities,
	CurrentPrioritiesSchema,
} from "@tedix/api-contract/schemas/user-settings";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import {
	getUserConfig,
	putUserConfig,
	type UserConfigKey,
} from "@tedix/db/queries/user-configs";
import { CallNotApplied } from "./call-failure";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";

export const PRIORITIES_UNAVAILABLE =
	"Priorities can be saved only in a turn the signed-in person sent themself.";

/** What a turn may say about the sender's priorities. */
export type TurnPriorities =
	| ({ status: "saved" } & Pick<CurrentPriorities, "text" | "confirmedAt">)
	| { status: "none" }
	/** Someone else can open this chat, so whether any are saved stays unsaid. */
	| { status: "hidden" }
	| { status: "unavailable" };

/** Workspace actors use the sign-in subject; the row uses the user id. */
async function prioritiesKey(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	actorId: string,
): Promise<UserConfigKey | null> {
	const member = await getMemberAccessByUserId(
		coreQueryDb(env),
		scope.organizationId,
		actorId,
	);
	if (!member?.userId || member.status !== "active") return null;
	return {
		userId: member.userId,
		namespace: CURRENT_PRIORITIES_NAMESPACE,
		key: scope.organizationId,
	};
}

/** Call only for a chat nobody but this person can open. */
export async function readPriorities(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	actorId: string,
): Promise<TurnPriorities> {
	const key = await prioritiesKey(env, scope, actorId);
	if (!key) return { status: "unavailable" };
	const row = await getUserConfig(coreQueryDb(env), key);
	const saved = CurrentPrioritiesSchema.safeParse(row?.value).data;
	return saved
		? { status: "saved", text: saved.text, confirmedAt: saved.confirmedAt }
		: { status: "none" };
}

/** The text to save, or why it cannot be saved, checked before anyone is asked. */
export function prioritiesText(input: unknown): string | { error: string } {
	const text = (input as { text?: unknown } | null | undefined)?.text;
	if (typeof text !== "string")
		return { error: "Give the priorities as text, one per line." };
	const trimmed = text.trim();
	if (trimmed.length > CURRENT_PRIORITIES_MAX_CHARS)
		return {
			error: `Priorities hold at most ${CURRENT_PRIORITIES_MAX_CHARS} characters. Shorten them and show the person the new text.`,
		};
	if (containsCardSecret(trimmed))
		return { error: "Priorities never hold a password, key or token." };
	return trimmed;
}

/**
 * Saves what the person confirmed. In a private chat the text replaces what
 * was saved, and empty text removes it. Where others can open the chat the
 * agent cannot see what is saved, so the text is added instead, and the
 * answer never repeats what was there.
 */
export async function savePriorities(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	input: { actorId: string; text: string; shared: boolean },
) {
	const { text, shared } = input;
	if (shared && !text)
		throw new CallNotApplied(
			"Saved priorities can be removed only in a chat nobody else can open.",
		);
	const key = await prioritiesKey(env, scope, input.actorId);
	if (!key)
		throw new CallNotApplied("An active organization membership is required.");
	const db = coreDb(env);
	for (let attempt = 0; attempt < 3; attempt++) {
		const row = await getUserConfig(db, key);
		const before = CurrentPrioritiesSchema.safeParse(row?.value).data?.text;
		const next = shared && before ? `${before}\n${text}` : text;
		if (next.length > CURRENT_PRIORITIES_MAX_CHARS)
			throw new CallNotApplied(
				"There is no room to add this. Ask the person to review their priorities in a private chat.",
			);
		const confirmedAt = new Date().toISOString();
		const saved = await putUserConfig(db, {
			...key,
			value: next ? { text: next, confirmedAt, confirmedBy: key.userId } : {},
			expectedRevision: row?.revision ?? 0,
		});
		if (saved.ok)
			return { status: next ? "saved" : "removed", text, confirmedAt };
	}
	throw new CallNotApplied(
		"The priorities were being changed at the same time. Try again.",
	);
}

/** Words only, so Markdown, list marks and case do not matter. */
const words = (text: string) =>
	` ${(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;

function priorityLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => words(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")))
		.filter((line) => line.trim());
}

/**
 * Whether the person agreed to this text: every line was in the reply they
 * answered or is an edit in their own answer, and at least one was shown.
 */
export function agreedPriorities(
	reply: string,
	answer: string,
	text: string,
): boolean {
	const shown = words(reply);
	const edits = words(answer);
	const lines = priorityLines(text);
	return (
		lines.some((line) => shown.includes(line)) &&
		lines.every((line) => shown.includes(line) || edits.includes(line))
	);
}

/** Whether the reply or message repeats any saved priority. */
export function repeatsPriority(said: string, text: string): boolean {
	const shown = words(said);
	return priorityLines(text).some((line) => shown.includes(line));
}

/** The reply the person had in front of them when they sent this turn. */
export function previousReply(
	store: Pick<WorkspaceStorage, "exec">,
	conversationId: string,
	turnId: string,
): string {
	return store
		.exec<{ message: string }>(
			`SELECT message FROM messages WHERE conversation_id = ?1 AND turn_id = (
				SELECT turn_id FROM messages WHERE conversation_id = ?1 AND turn_id != ?2 ORDER BY seq DESC LIMIT 1
			) ORDER BY seq`,
			conversationId,
			turnId,
		)
		.map((row) => JSON.parse(row.message) as Message)
		.flatMap((message) =>
			message.role === "assistant"
				? message.content.flatMap((block) =>
						block.type === "text" ? [block.text] : [],
					)
				: [],
		)
		.join("\n");
}
