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
	"Priorities can be read or saved only in a turn the signed-in person sent themself.";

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

/** What `person.priorities` answers: the list itself, only where nobody else reads it. */
export async function ownPriorities(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	input: { actorId: string; shared: boolean },
) {
	if (input.shared)
		throw new CallNotApplied(
			"Saved priorities can be read only in a chat nobody else can open. The person also sees them in Settings > Memory.",
		);
	const saved = await readPriorities(env, scope, input.actorId);
	if (saved.status === "saved")
		return {
			status: saved.status,
			text: saved.text,
			confirmedAt: saved.confirmedAt,
		};
	if (saved.status === "none") return { status: saved.status, text: "" };
	throw new CallNotApplied("An active organization membership is required.");
}

export interface PrioritiesInput {
	text: string;
	/** The text is the whole list; without it the lines join what is saved. */
	replace: boolean;
}

/** What to save, or why it cannot be saved, checked before anyone is asked. */
export function prioritiesInput(
	input: unknown,
): PrioritiesInput | { error: string } {
	const given = input as
		| { text?: unknown; replace?: unknown }
		| null
		| undefined;
	const text = given?.text;
	const replace = given?.replace === true;
	if (typeof text !== "string")
		return { error: "Give the priorities as text, one per line." };
	const trimmed = text.trim();
	if (!trimmed && !replace)
		return { error: "Pass replace: true with empty text to remove them all." };
	if (trimmed.length > CURRENT_PRIORITIES_MAX_CHARS)
		return {
			error: `Priorities hold at most ${CURRENT_PRIORITIES_MAX_CHARS} characters. Shorten them and show the person the new text.`,
		};
	if (containsCardSecret(trimmed))
		return { error: "Priorities never hold a password, key or token." };
	return { text: trimmed, replace };
}

/**
 * Saves what the person confirmed. New lines go first and what was saved
 * stays, unless the text replaces the whole list; replacing with nothing
 * removes it. Where others can open the chat the agent cannot see what is
 * saved, so it only adds there, and the answer never repeats what was there.
 */
export async function savePriorities(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	input: PrioritiesInput & { actorId: string; shared: boolean },
) {
	const { text, replace, shared } = input;
	if (shared && replace)
		throw new CallNotApplied(
			"Saved priorities can be replaced or removed only in a chat nobody else can open.",
		);
	const key = await prioritiesKey(env, scope, input.actorId);
	if (!key)
		throw new CallNotApplied("An active organization membership is required.");
	const db = coreDb(env);
	const added = priorityLines(text);
	for (let attempt = 0; attempt < 3; attempt++) {
		const row = await getUserConfig(db, key);
		const before = CurrentPrioritiesSchema.safeParse(row?.value).data?.text;
		const kept = replace
			? []
			: (before?.split("\n") ?? []).filter(
					(line) => !priorityLines(line).some((own) => added.includes(own)),
				);
		const next = [text, ...kept].join("\n");
		if (next.length > CURRENT_PRIORITIES_MAX_CHARS)
			throw new CallNotApplied(
				"There is no room to add this. In a private chat, show the person a shorter list and replace it.",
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
