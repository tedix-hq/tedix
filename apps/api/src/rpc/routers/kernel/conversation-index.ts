import { baseErrorConstructors } from "@tedix/api-contract/errors";
/**
 * Kernel — durable Home conversation index (`kernel_conversations`).
 *
 * - **Write-through** ({@link applyKernelConversationEvent}): called from the
 *   kernel event choke point (`insertKernelRuntimeEvent`) for the kinds that
 *   matter. One upsert per relevant event; irrelevant kinds (e.g. the ~3s
 *   `message.delta` stream) cost nothing. Always fail-soft — a projection
 *   failure must never break the event write.
 * - **Indexed page read** ({@link selectKernelConversationIndexPage}): ordered
 *   by `last_message_at DESC, conversation_id DESC` with a real keyset cursor.
 *
 * `kernel_runtime_events` stays the source of truth; this table is a
 * rebuildable read model. An
 * operator rename ALWAYS beats an auto-generated title, which beats the
 * instant first-message placeholder, regardless of event order
 * (`title_source`: `rename` > `autoTitle` > `provisional` > payload/none).
 * `provisional` is projection-only (no `conversation.updated` event): the
 * write-through stamps it from the FIRST user message of a topical
 * conversation so the sidebar never shows "New chat" after a reload, and a
 * ledger rebuild simply drops it (the auto-title event re-titles).
 *
 * This module must NOT import kernel-runtime.ts or run-store.ts (both import
 * this module; a value import back would create a cycle).
 */

import {
	listKernelConversationOpeningTurns,
	stampUnstampedKernelConversationOrigins,
} from "@tedix/db/queries/kernel-conversations/origins";
import {
	type KernelConversationRow,
	listKernelConversationPage,
} from "@tedix/db/queries/kernel-conversations/reads";
import {
	type RecordKernelConversationMessageParams,
	recordKernelConversationArchived,
	recordKernelConversationDeleted,
	recordKernelConversationMessage,
	recordKernelConversationPinned,
	recordKernelConversationTitle,
} from "@tedix/db/queries/kernel-conversations/writes";
import type { KernelConversationOrigin } from "@tedix/db/schema/kernel-conversations";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import type { BaseContext } from "../../orpc";
import {
	kernelConversationOriginFromPayload,
	recoverKernelConversationOrigin,
} from "./conversation-origin";
import {
	errorMessage,
	nonNullRecord,
	stringFromPayload,
} from "./runtime-shared";

/**
 * Provenance marker on auto-title `conversation.updated` payloads. The
 * operator rename path stamps `source: "kernelRuntime.renameConversation"`;
 * any non-auto source counts as a rename for title precedence. (Declared here
 * so conversation-title.ts can import it without a module cycle; re-exported
 * there for existing callers.)
 */
export const KERNEL_AUTO_TITLE_SOURCE = "kernelRuntime.autoTitle";

/** The org's durable main Home thread — never auto- or provisionally titled. */
export const HOME_MAIN_CONVERSATION_ID = "home:main";

/**
 * Marker-per-run smoke/evidence conversations (CI-only, `Date.now()`-suffixed,
 * consumed as machine-readable release-gate JSON — never opened by a human in
 * the Tedix OS sidebar). Auto-titling these would spend a real LLM call per CI run
 * for zero user-visible benefit, so they're excluded defense-in-depth
 * regardless of which code path a future turn-settle dispatch runs through.
 * See the retired steering live smoke and
 * `scripts/mcp/tasks-live-smoke.ts`.
 * (Declared here rather than in conversation-title.ts so the write-through
 * projection can use it without a module cycle; re-exported there.)
 */
export const EPHEMERAL_HOME_CONVERSATION_PREFIXES = [
	"home:kernel-steering:",
	"home:mcp-tasks-live-smoke-",
	"home:tedi-coding-delegation-smoke:",
] as const;

export function isEphemeralHomeConversation(conversationId: string): boolean {
	return EPHEMERAL_HOME_CONVERSATION_PREFIXES.some((prefix) =>
		conversationId.startsWith(prefix),
	);
}

/** Titles that carry no information — never persist these. */
const PLACEHOLDER_TITLE_RE =
	/^(conversation|chat|session|thread|new|new chat|untitled|untitled chat|home|title)$/i;

/**
 * Refusal/apology-shaped model output — the title model (or the exchange it
 * summarized) declined instead of titling. Persisting it labels the chat
 * "I'm sorry, but I can't help with that" (observed live). Better no title
 * (the Tedix OS's "New chat" fallback) than a refusal as a permanent label.
 */
const REFUSAL_TITLE_RE =
	/^(i['’]?\s?m sorry\b|sorry\b|i apologi|i can['’]?t\b|i cannot\b|i['’]?m unable\b|unable to\b|i won['’]?t\b|as an ai\b)/i;

/** Upper bound on title words: a sidebar label, not a sentence. */
export const CONVERSATION_TITLE_MAX_WORDS = 6;

/** Hex ids and their fragments (`3f2a9c1e`, `3f2a9c1e-6b7d`). */
const HEX_ID_TITLE_RE = /^[0-9a-f]+(?:-[0-9a-f]+)*$/i;

/**
 * A code or id instead of words (`A304`, `Q3-17`, a uuid fragment): it has a
 * digit and either no run of three letters or only hex and dashes. Such a
 * label tells the reader nothing, so no title source persists one.
 */
export function isCodeLikeConversationTitle(
	title: string | null | undefined,
): boolean {
	const value = title?.trim() ?? "";
	if (!/\d/.test(value)) return false;
	if (value.length >= 8 && HEX_ID_TITLE_RE.test(value)) return true;
	return !/\p{L}{3}/u.test(value);
}

/** Leading politeness that spends title words ("Please", "Can you", "Bitte"). */
const REQUEST_PREAMBLE_RE =
	/^(?:please|pls|hey|hi|hello|hallo|bitte|can you|could you|would you|kannst du|könntest du)\b[\s,:]*/i;

/** Context envelopes are references, not the conversation's topic. */
export function stripConversationTitleContext(value: string): string {
	return value
		.replace(/\[\[tedix-context:[^\]\r\n]*\]\]/g, " ")
		.replace(/\[\[tedix-context:[^\r\n]*/g, " ")
		.trim();
}

/**
 * Pure model-output sanitizer: first non-empty line, markdown/quote wrappers
 * stripped, whitespace collapsed, trailing sentence punctuation removed,
 * capped at {@link CONVERSATION_TITLE_MAX_WORDS} words / 80 chars. Returns
 * `null` for empty, placeholder, refusal or code-like output so the caller
 * persists nothing rather than junk. (Declared here for
 * the provisional-title write-through; re-exported by conversation-title.ts.)
 */
export function sanitizeConversationTitle(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== "string") return null;
	let title =
		stripConversationTitleContext(raw)
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "";
	// Strip leading markdown/list decoration ("# ", "> ", "- ", "* ").
	title = title.replace(/^[#>*\-\s]+/, "");
	// Strip a leading "Title:" style prefix some models add.
	title = title.replace(/^title\s*[:-]\s*/i, "");
	// Unwrap symmetric quote/backtick wrappers (possibly nested).
	for (;;) {
		const wrapped = title.match(/^["'`“”‘’](.*)["'`“”‘’]$/);
		const inner = wrapped?.[1]?.trim();
		if (inner === undefined || inner.length === 0 || inner === title) break;
		title = inner;
	}
	title = title.replace(/\s+/g, " ").trim();
	title = title.replace(/[.!?,;:]+$/, "").trim();
	if (!title) return null;
	const words = title.split(" ");
	if (words.length > CONVERSATION_TITLE_MAX_WORDS)
		title = words.slice(0, CONVERSATION_TITLE_MAX_WORDS).join(" ");
	if (title.length > 80) title = title.slice(0, 80).trim();
	title = title.replace(/[.!?,;:]+$/, "").trim();
	if (PLACEHOLDER_TITLE_RE.test(title)) return null;
	if (REFUSAL_TITLE_RE.test(title)) return null;
	if (isCodeLikeConversationTitle(title)) return null;
	return title;
}

/**
 * Deterministic first-message title (provisional write-through + auto-title
 * fallback): the first sentence that yields a usable title, minus leading
 * politeness, so "A304. Please draft the reply" titles as "Draft the reply".
 */
export function fallbackConversationTitle(userContent: string): string | null {
	const content = stripConversationTitleContext(userContent);
	for (const sentence of content.split(/[.!?\n]/)) {
		let request = sentence.trim();
		const original = request;
		for (let previous = ""; previous !== request;) {
			previous = request;
			request = request.replace(REQUEST_PREAMBLE_RE, "");
		}
		if (request !== original)
			request = request.charAt(0).toUpperCase() + request.slice(1);
		const title = sanitizeConversationTitle(request);
		if (title) return title;
	}
	return null;
}

/** Composite keyset cursor separator — never appears in an ISO timestamp. */
const CURSOR_SEPARATOR = "|";

const MESSAGE_EVENT_KINDS = new Set(["message.received", "message.completed"]);

/**
 * `rename` > `autoTitle` > `provisional`. `provisional` is the instant
 * deterministic first-message placeholder written through the projection only
 * (never a `conversation.updated` event) so a brand-new conversation has a
 * sidebar label before the post-settle auto-title lands and replaces it.
 */
export type KernelConversationTitleSource =
	| "rename"
	| "autoTitle"
	| "provisional";

export interface KernelConversationCursor {
	lastMessageAt: string;
	conversationId: string;
}

export function encodeKernelConversationCursor(row: {
	lastMessageAt: string;
	conversationId: string;
}): string {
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

function titleFromEventPayload(
	payload: Record<string, unknown> | undefined,
): string | undefined {
	return (
		stringFromPayload(nonNullRecord(payload?.conversation)?.title) ??
		stringFromPayload(payload?.title)
	);
}

/**
 * Soft-delete marker on a `conversation.updated` payload — sibling to
 * {@link titleFromEventPayload}. `kernelRuntime.deleteConversation` reuses the
 * SAME event kind `renameConversation` writes (never a new kind, never a hard
 * delete of the event row) with a `deletedAt` ISO timestamp instead of a
 * `title`. Once set, the projection's `deleted_at` column is sticky — a later
 * event for the conversation (e.g. a stray late-arriving message) must never
 * clear it back to visible.
 */
function deletedAtFromEventPayload(
	payload: Record<string, unknown> | undefined,
): string | undefined {
	return (
		stringFromPayload(nonNullRecord(payload?.conversation)?.deletedAt) ??
		stringFromPayload(payload?.deletedAt)
	);
}

/**
 * Pin marker on a `conversation.updated` payload — sibling to
 * {@link deletedAtFromEventPayload}. `kernelRuntime.pinConversation` reuses the
 * SAME event kind with a `pinned` boolean. Returns the boolean when the key is
 * present (`true` pins, `false` unpins), or `undefined` when this event is not a
 * pin event (a rename/delete) so the pin branch is skipped. Unlike deletedAt,
 * pinnedAt is CLEARABLE — an unpin event sets the projection column back to null.
 */
function pinnedFromEventPayload(
	payload: Record<string, unknown> | undefined,
): boolean | undefined {
	const nested = nonNullRecord(payload?.conversation)?.pinned;
	if (typeof nested === "boolean") return nested;
	return typeof payload?.pinned === "boolean" ? payload.pinned : undefined;
}

/** Clearable archive marker carried by `conversation.updated` events. */
function archivedFromEventPayload(
	payload: Record<string, unknown> | undefined,
): boolean | undefined {
	const nested = nonNullRecord(payload?.conversation)?.archived;
	if (typeof nested === "boolean") return nested;
	return typeof payload?.archived === "boolean" ? payload.archived : undefined;
}

function titleSourceFromEventPayload(
	payload: Record<string, unknown> | undefined,
): Exclude<KernelConversationTitleSource, "provisional"> {
	return stringFromPayload(payload?.source) === KERNEL_AUTO_TITLE_SOURCE
		? "autoTitle"
		: "rename";
}

/**
 * The conversation-index bump a `message.received` / `message.completed`
 * event produces, or `null` for every other kind. Pure: callers either apply
 * it through {@link applyKernelConversationEvent} or compose it into the
 * turn-ingress batch (`persistKernelTurnStart`).
 */
export function kernelConversationMessageParams(
	event: KernelRuntimeEvent,
): RecordKernelConversationMessageParams | null {
	if (!MESSAGE_EVENT_KINDS.has(event.kind)) return null;
	const payload = nonNullRecord(event.payload);
	const channel = stringFromPayload(payload?.channel) ?? null;
	// Instant provisional title: the FIRST user message of an untitled
	// topical Home conversation labels the sidebar synchronously (no LLM,
	// same statement as the recency/count bump) so a reload in the first
	// seconds never shows "New chat". `title_source='provisional'` is the
	// weakest source — the post-settle auto-title overwrites it, a rename
	// beats both. Projection-only by design: no `conversation.updated`
	// event, so the auto-title guard (which counts those events) is not
	// blocked and a ledger rebuild simply drops the placeholder.
	const provisionalTitle =
		event.kind === "message.received" &&
		stringFromPayload(payload?.role) === "user" &&
		event.conversationId !== HOME_MAIN_CONVERSATION_ID &&
		!isEphemeralHomeConversation(event.conversationId)
			? fallbackConversationTitle(stringFromPayload(payload?.content) ?? "")
			: null;
	return {
		organizationId: event.organizationId,
		conversationId: event.conversationId,
		channel,
		createdAt: event.createdAt,
		provisionalTitle,
		// Only the turn-ingress event carries a stamp (run-store.ts
		// `stampConversationOrigin`). `null` here means "this event says
		// nothing about origin" — the query leaves the column untouched
		// rather than writing a default, so a `message.completed` can never
		// reclassify a conversation. The list read can recover an opening-turn
		// stamp from historical authorship when this field was absent.
		origin: kernelConversationOriginFromPayload(payload),
	};
}

/**
 * Write-through from the kernel event choke point. Cost per event:
 * - `message.received` / `message.completed`: ONE upsert (bump
 *   `last_message_at` monotonically, `message_count + 1`).
 * - `conversation.updated`: ONE upsert (title; rename always beats autoTitle).
 * - Every other kind: zero statements.
 *
 * FAIL-SOFT: never throws — a projection failure (including the table not
 * existing yet before the schema sync lands) must never break the event write.
 */
export async function applyKernelConversationEvent(
	db: BaseContext["db"],
	event: KernelRuntimeEvent,
): Promise<void> {
	try {
		const message = kernelConversationMessageParams(event);
		if (message) {
			await recordKernelConversationMessage(db, message);
			return;
		}
		if (event.kind === "conversation.updated") {
			const payload = nonNullRecord(event.payload);
			const deletedAt = deletedAtFromEventPayload(payload);
			if (deletedAt) {
				// Legacy conversation.updated deletedAt frames and the permanent-delete
				// tombstone both hide the projection row.
				// Sticky: COALESCE never clears an already-set deletedAt back to
				// null, so a stray later event for a deleted conversation can never
				// resurrect it in the list.
				await recordKernelConversationDeleted(db, {
					organizationId: event.organizationId,
					conversationId: event.conversationId,
					createdAt: event.createdAt,
					deletedAt,
				});
				return;
			}
			const archived = archivedFromEventPayload(payload);
			if (archived !== undefined) {
				await recordKernelConversationArchived(db, {
					organizationId: event.organizationId,
					conversationId: event.conversationId,
					createdAt: event.createdAt,
					archived,
				});
				return;
			}
			const pinned = pinnedFromEventPayload(payload);
			if (pinned !== undefined) {
				// kernelRuntime.pinConversation — set/clear the pin marker. Unlike
				// deletedAt this is NOT sticky: an unpin (`pinned: false`) writes null.
				// A pin event does not bump recency (last_message_at only seeds a row
				// message events have not created yet).
				await recordKernelConversationPinned(db, {
					organizationId: event.organizationId,
					conversationId: event.conversationId,
					createdAt: event.createdAt,
					pinned,
				});
				return;
			}
			const title = titleFromEventPayload(payload);
			if (!title) return;
			const titleSource = titleSourceFromEventPayload(payload);
			await recordKernelConversationTitle(db, {
				organizationId: event.organizationId,
				conversationId: event.conversationId,
				createdAt: event.createdAt,
				title,
				titleSource,
			});
		}
	} catch (error) {
		console.warn("[kernelRuntime] conversation index write-through failed", {
			organizationId: event.organizationId,
			conversationId: event.conversationId,
			kind: event.kind,
			error: errorMessage(error),
		});
	}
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
		// `isEphemeralHomeConversation` already declared these "never opened by a
		// human in the Tedix OS sidebar", but only auto-titling honoured that; without
		// it marker-per-run CI smoke threads crowd the list. Honour the existing
		// declaration on the list read too.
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
