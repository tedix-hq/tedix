/** Tedi email addresses and messages. */
import type {
	tediEmailAddresses as d1TediEmailAddresses,
	tediEmailEvents as d1TediEmailEvents,
	tediEmailMessages as d1TediEmailMessages,
	tediEmailThreads as d1TediEmailThreads,
} from "../../schema/tedi-email";
import { organizations } from "./access";
import { tedis } from "./tedis";
import { sql } from "drizzle-orm";
import {
	bigint,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const tediEmailAddresses = pgTable(
	"tedi_email_addresses",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		address: text("address").notNull(),
		localPart: text("local_part").notNull(),
		domain: text("domain").notNull(),
		kind: text("kind")
			.$type<NonNullable<(typeof d1TediEmailAddresses.$inferSelect)["kind"]>>()
			.notNull()
			.default("primary"),
		status: text("status")
			.$type<
				NonNullable<(typeof d1TediEmailAddresses.$inferSelect)["status"]>
			>()
			.notNull()
			.default("active"),
		routingPolicy:
			jsonb("routing_policy").$type<
				NonNullable<(typeof d1TediEmailAddresses.$inferSelect)["routingPolicy"]>
			>(),
		createdBy: text("created_by"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_tedi_email_address").on(t.address),
		index("idx_tedi_email_addresses_tedi").on(t.tediId, t.status),
		index("idx_tedi_email_addresses_org").on(t.organizationId, t.status),
		foreignKey({
			name: "tedi_email_addresses_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_addresses_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailAttachments = pgTable(
	"tedi_email_attachments",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id").notNull(),
		filename: text("filename"),
		contentType: text("content_type"),
		size: bigint("size", { mode: "number" }),
		r2Key: text("r2_key"),
		contentId: text("content_id"),
		disposition: text("disposition"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_attachments_message").on(t.messageId),
		foreignKey({
			name: "tedi_email_attachments_message_id_tedi_email_messages_id_fk",
			columns: [t.messageId],
			foreignColumns: [tediEmailMessages.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailEvents = pgTable(
	"tedi_email_events",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id"),
		threadId: text("thread_id"),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		eventType: text("event_type").notNull(),
		provider: text("provider"),
		payload:
			jsonb("payload_json").$type<
				NonNullable<(typeof d1TediEmailEvents.$inferSelect)["payload"]>
			>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_events_message").on(t.messageId),
		index("idx_tedi_email_events_thread").on(t.threadId),
		index("idx_tedi_email_events_tedi_created").on(t.tediId, t.createdAt),
		foreignKey({
			name: "tedi_email_events_message_id_tedi_email_messages_id_fk",
			columns: [t.messageId],
			foreignColumns: [tediEmailMessages.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_events_thread_id_tedi_email_threads_id_fk",
			columns: [t.threadId],
			foreignColumns: [tediEmailThreads.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailMessages = pgTable(
	"tedi_email_messages",
	{
		id: text("id").primaryKey(),
		threadId: text("thread_id").notNull(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		direction: text("direction")
			.$type<
				NonNullable<(typeof d1TediEmailMessages.$inferSelect)["direction"]>
			>()
			.notNull(),
		fromAddr: text("from_addr").notNull(),
		from: jsonb("from_json").$type<
			NonNullable<(typeof d1TediEmailMessages.$inferSelect)["from"]>
		>(),
		to: jsonb("to_json")
			.$type<NonNullable<(typeof d1TediEmailMessages.$inferSelect)["to"]>>()
			.notNull(),
		cc: jsonb("cc_json").$type<
			NonNullable<(typeof d1TediEmailMessages.$inferSelect)["cc"]>
		>(),
		bcc: jsonb("bcc_json").$type<
			NonNullable<(typeof d1TediEmailMessages.$inferSelect)["bcc"]>
		>(),
		replyTo:
			jsonb("reply_to_json").$type<
				NonNullable<(typeof d1TediEmailMessages.$inferSelect)["replyTo"]>
			>(),
		subject: text("subject").notNull(),
		bodyPreview: text("body_preview"),
		textBody: text("text_body"),
		htmlR2Key: text("html_r2_key"),
		rawR2Key: text("raw_r2_key"),
		messageIdHeader: text("message_id_header"),
		inReplyTo: text("in_reply_to"),
		references:
			jsonb("references_json").$type<
				NonNullable<(typeof d1TediEmailMessages.$inferSelect)["references"]>
			>(),
		providerMessageId: text("provider_message_id"),
		receivedAt: text("received_at"),
		sentAt: text("sent_at"),
		readAt: text("read_at"),
		archivedAt: text("archived_at"),
		spamScore: doublePrecision("spam_score"),
		status: text("status")
			.$type<NonNullable<(typeof d1TediEmailMessages.$inferSelect)["status"]>>()
			.notNull(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_messages_thread").on(t.threadId, t.createdAt),
		index("idx_tedi_email_messages_tedi_created").on(t.tediId, t.createdAt),
		index("idx_tedi_email_messages_message_id").on(t.tediId, t.messageIdHeader),
		index("idx_tedi_email_messages_unread").on(t.tediId, t.readAt, t.direction),
		foreignKey({
			name: "tedi_email_messages_thread_id_tedi_email_threads_id_fk",
			columns: [t.threadId],
			foreignColumns: [tediEmailThreads.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_messages_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_messages_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailThreads = pgTable(
	"tedi_email_threads",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		subjectNorm: text("subject_norm").notNull(),
		participants:
			jsonb("participants_json").$type<
				NonNullable<(typeof d1TediEmailThreads.$inferSelect)["participants"]>
			>(),
		lastMessageAt: text("last_message_at").notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1TediEmailThreads.$inferSelect)["status"]>>()
			.notNull()
			.default("open"),
		labels:
			jsonb("labels_json").$type<
				NonNullable<(typeof d1TediEmailThreads.$inferSelect)["labels"]>
			>(),
		unreadCount: bigint("unread_count", { mode: "number" })
			.notNull()
			.default(0),
		senderTrust: text("sender_trust")
			.$type<
				NonNullable<(typeof d1TediEmailThreads.$inferSelect)["senderTrust"]>
			>()
			.notNull()
			.default("trusted"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_tedi_email_threads_tedi_last").on(t.tediId, t.lastMessageAt),
		index("idx_tedi_email_threads_org").on(t.organizationId),
		index("idx_tedi_email_threads_status").on(t.tediId, t.status),
		index("idx_tedi_email_threads_subject").on(t.tediId, t.subjectNorm),
		foreignKey({
			name: "tedi_email_threads_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_threads_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediEmailTrustedRecipients = pgTable(
	"tedi_email_trusted_recipients",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		address: text("address").notNull(),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
	},
	(t) => [
		uniqueIndex("uniq_tedi_email_trusted_recipient_active")
			.on(t.tediId, t.address)
			.where(sql`${t.revokedAt} IS NULL`),
		index("idx_tedi_email_trusted_recipients_org_tedi").on(
			t.organizationId,
			t.tediId,
		),
		foreignKey({
			name: "tedi_email_trusted_recipients_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_email_trusted_recipients_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
