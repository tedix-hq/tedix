import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	listKernelConversationOpeningTurns,
	stampUnstampedKernelConversationOrigins,
} from "@tedix/db/queries/kernel-conversations/origins";
import {
	type KernelConversationCursor,
	type KernelConversationRow,
	listKernelConversationPage,
} from "@tedix/db/queries/kernel-conversations/reads";
import type { KernelConversationOrigin } from "@tedix/db/schema/kernel-conversations";
import type { BaseContext } from "../../orpc";
import { EPHEMERAL_HOME_CONVERSATION_PREFIXES } from "./conversation-ids";
import { recoverKernelConversationOrigin } from "./conversation-origin";
import { errorMessage } from "./runtime-shared";

/** Composite keyset cursor separator — never appears in an ISO timestamp. */
const CURSOR_SEPARATOR = "|";

export function encodeKernelConversationCursor(
	row: KernelConversationCursor,
): string {
	return `${row.lastMessageAt}${CURSOR_SEPARATOR}${row.conversationId}`;
}

export function parseKernelConversationCursor(
	cursor: string | undefined,
): KernelConversationCursor | null {
	if (!cursor) return null;
	const separatorAt = cursor.indexOf(CURSOR_SEPARATOR);
	if (separatorAt <= 0 || separatorAt === cursor.length - 1) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: "Invalid conversation cursor",
		});
	}
	return {
		lastMessageAt: cursor.slice(0, separatorAt),
		// The conversation id may itself contain the separator; only the first
		// occurrence splits (ISO timestamps never contain it).
		conversationId: cursor.slice(separatorAt + 1),
	};
}

/**
 * Indexed keyset page read: `ORDER BY last_message_at DESC, conversation_id
 * DESC`, cursor `(last_message_at, conversation_id) < (cursor)`.
 */
export async function selectKernelConversationIndexPage(
	db: BaseContext["db"],
	input: {
		organizationId: string;
		cursor: KernelConversationCursor | null;
		limit: number;
		workspaceId?: string;
		includeArchived?: boolean;
		excludeAutomated?: boolean;
	},
): Promise<KernelConversationRow[]> {
	return listKernelConversationPage(db, {
		...input,
		hiddenPrefixes: EPHEMERAL_HOME_CONVERSATION_PREFIXES,
	});
}

/** Repair legacy origins for the authorized Home rows on a list page. */
export async function backfillKernelConversationOrigins(
	db: BaseContext["db"],
	organizationId: string,
	rows: readonly KernelConversationRow[],
): Promise<Map<string, KernelConversationOrigin>> {
	const recovered = new Map<string, KernelConversationOrigin>();
	const candidates = rows.filter(
		(row) =>
			row.origin == null &&
			!row.deletedAt &&
			row.messageCount > 0 &&
			(row.channel ?? "home") === "home",
	);
	try {
		for (let start = 0; start < candidates.length; start += 40) {
			const [first, ...rest] = candidates.slice(start, start + 40);
			if (!first) break;
			const turns = await listKernelConversationOpeningTurns(
				db,
				organizationId,
				[first, ...rest],
			);
			const originByConversation = new Map<
				string,
				KernelConversationOrigin | null
			>();
			const creationTimes = new Map(
				[first, ...rest].map((row) => [row.conversationId, row.createdAt]),
			);
			for (const turn of turns) {
				originByConversation.set(
					turn.conversationId,
					originByConversation.has(turn.conversationId) ||
						creationTimes.get(turn.conversationId) !== turn.createdAt
						? null
						: recoverKernelConversationOrigin(turn),
				);
			}
			const [firstStamp, ...restStamps] = [first, ...rest].flatMap((row) => {
				const origin = originByConversation.get(row.conversationId);
				return origin ? [{ ...row, origin }] : [];
			});
			if (!firstStamp) continue;
			const updated = await stampUnstampedKernelConversationOrigins(
				db,
				organizationId,
				[firstStamp, ...restStamps],
			);
			for (const row of updated)
				if (row.origin) recovered.set(row.conversationId, row.origin);
		}
	} catch (error) {
		console.warn(
			"[kernelRuntime] conversation origin backfill failed",
			errorMessage(error),
		);
	}
	return recovered;
}
