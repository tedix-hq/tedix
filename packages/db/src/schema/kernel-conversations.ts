import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const KERNEL_CONVERSATION_TITLE_SOURCE_VALUES = [
	"rename",
	"autoTitle",
	"provisional",
] as const;

/**
 * Who originated a Home conversation: a human operator at an interactive
 * surface (`human`) or machine traffic — an MCP probe, a smoke test, a
 * scheduled job, a tedi, an external coding agent (`agent`).
 *
 * NULL is NOT a third state: it means "unstamped", which every row written
 * before this column existed is, and it MUST read as `human`. Defaulting the
 * unknown case to `agent` would empty the operator's sidebar the moment a
 * consumer filters on origin. Read it through
 * `kernelConversationOriginOrHuman()` rather than testing the column directly.
 */
export const KERNEL_CONVERSATION_ORIGIN_VALUES = ["human", "agent"] as const;

export type KernelConversationOrigin =
	(typeof KERNEL_CONVERSATION_ORIGIN_VALUES)[number];

/** Absent (legacy/unstamped) origin reads as `human`. Never invert this. */
export function kernelConversationOriginOrHuman(
	origin: string | null | undefined,
): KernelConversationOrigin {
	return origin === "agent" ? "agent" : "human";
}

/**
 * Home conversation index — a durable projection over `kernel_runtime_events`.
 *
 * `kernelRuntime.listConversations` historically derived the org's Home
 * conversation list from the newest `limit * 10` event rows, so busy orgs aged
 * topical chats out of the sidebar entirely and pagination cursors were
 * event-window artifacts. This table is the indexed read model: one row per
 * (org, conversation), maintained write-through from the kernel event choke
 * point (`insertKernelRuntimeEvent`) and lazily backfilled from the event
 * ledger on first read. `kernel_runtime_events` stays the source of truth —
 * this projection is rebuildable from it at any time.
 *
 * `title_source` mirrors the rename/auto-title overlay semantics: an operator
 * rename (`rename`) always beats an auto-generated title (`autoTitle`), which
 * in turn beats the instant first-message placeholder (`provisional`),
 * regardless of event order. `provisional` rows are projection-only (no
 * `conversation.updated` event) — a rebuild from the ledger drops them, and
 * the post-settle auto-title replaces them seconds later.
 */
export const kernelConversations = sqliteTable(
	"kernel_conversations",
	{
		/** Deterministic `${organizationId}:${conversationId}`. */
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		conversationId: text("conversation_id").notNull(),
		title: text("title"),
		titleSource: text("title_source", {
			enum: KERNEL_CONVERSATION_TITLE_SOURCE_VALUES,
		}),
		/** Newest event payload channel; null renders as "home". */
		channel: text("channel"),
		/**
		 * Conversation-origin stamp — see
		 * {@link KERNEL_CONVERSATION_ORIGIN_VALUES}. Written through from the
		 * kernel event choke point on the FIRST user turn of a conversation
		 * (`message.received` with `payload.origin`), derived from the request's
		 * authenticated principal class, never from title text.
		 *
		 * Legacy rows can be backfilled from authenticated opening-turn authorship.
		 * Rows with unknown origins stay NULL and read as `human`. Once a human
		 * message lands the row is `human` forever, and an agent message into a
		 * conversation that already has unstamped history leaves it NULL rather
		 * than reclassifying an operator's chat as machine traffic.
		 */
		origin: text("origin", { enum: KERNEL_CONVERSATION_ORIGIN_VALUES }),
		/** Canonical Workspace association; null keeps organization Home threads global. */
		workspaceId: text("workspace_id"),
		/** Last selected Workspace workpiece. These are context references, not authority. */
		workpieceKind: text("workpiece_kind", { enum: ["gadget", "output"] }),
		workpieceId: text("workpiece_id"),
		lastMessageAt: text("last_message_at").notNull(),
		messageCount: integer("message_count").notNull().default(0),
		/**
		 * Permanent-delete tombstone. `kernelRuntime.deleteConversation` purges
		 * conversation-owned runtime state, then retains this marker so late child
		 * frames cannot make the conversation visible again. Never cleared.
		 */
		deletedAt: text("deleted_at"),
		/** Clearable archive marker; unlike deletion, restore sets this back to null. */
		archivedAt: text("archived_at"),
		/**
		 * Pin marker (nullable ISO timestamp, like `deletedAt`). Set/cleared by
		 * `kernelRuntime.pinConversation` via the SAME `conversation.updated` event
		 * kind (a `pinned` boolean payload sibling to `title`/`deletedAt`), so pins
		 * are org-durable and shared across every surface (Tedix OS + CLI) — not a
		 * per-user overlay. Unlike `deletedAt`, this is CLEARABLE (unpin sets null).
		 * Non-null = pinned; each surface sorts pinned-first in its own read.
		 */
		pinnedAt: text("pinned_at"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("idx_kernel_conversations_org_conversation").on(
			table.organizationId,
			table.conversationId,
		),
		// Covers the sidebar/⌘K list read:
		// WHERE organization_id=? ORDER BY last_message_at DESC, conversation_id DESC
		// (SQLite scans the composite index backwards; conversation_id is the
		// stable pagination tiebreak).
		index("idx_kernel_conversations_org_last_message").on(
			table.organizationId,
			table.lastMessageAt,
			table.conversationId,
		),
		index("idx_kernel_conversations_org_workspace_last_message").on(
			table.organizationId,
			table.workspaceId,
			table.lastMessageAt,
			table.conversationId,
		),
	],
);
export const KERNEL_CONVERSATION_GRANT_ACCESS_VALUES = [
	"read",
	"edit",
	"owner",
] as const;
/**
 * Human co-drive access grants for Home conversations.
 *
 * Default policy is intentionally additive/backward-compatible: when a
 * conversation has ZERO grant rows, the Kernel preserves today's org-wide
 * visibility for org members. Adding the first row opts that conversation into
 * this ladder; only listed humans can read/edit/own it. Runtime bodies remain
 * bound executors and are not granted through this table.
 */
export const kernelConversationGrants = sqliteTable(
	"kernel_conversation_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		conversationId: text("conversation_id").notNull(),
		granteeDescopeUserId: text("grantee_descope_user_id").notNull(),
		access: text("access", {
			enum: KERNEL_CONVERSATION_GRANT_ACCESS_VALUES,
		}).notNull(),
		createdByDescopeUserId: text("created_by_descope_user_id"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_kernel_conversation_grants_user").on(
			table.organizationId,
			table.granteeDescopeUserId,
		),
		uniqueIndex("idx_kernel_conversation_grants_unique_user").on(
			table.organizationId,
			table.conversationId,
			table.granteeDescopeUserId,
		),
	],
);
export type KernelConversationGrantAccess =
	(typeof KERNEL_CONVERSATION_GRANT_ACCESS_VALUES)[number];
export type KernelConversation = typeof kernelConversations.$inferSelect;
export type NewKernelConversation = typeof kernelConversations.$inferInsert;
export type KernelConversationGrant =
	typeof kernelConversationGrants.$inferSelect;
export type NewKernelConversationGrant =
	typeof kernelConversationGrants.$inferInsert;
