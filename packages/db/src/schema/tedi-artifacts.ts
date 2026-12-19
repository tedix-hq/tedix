import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export const TEDI_ARTIFACT_KIND_VALUES = [
	"file",
	"image",
	"document",
	"spreadsheet",
	"presentation",
	"widget",
	"log",
	"link",
	"other",
] as const;
export type TediArtifactKind = (typeof TEDI_ARTIFACT_KIND_VALUES)[number];
export const tediArtifacts = sqliteTable(
	"tedi_artifacts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		conversationId: text("conversation_id"),
		runId: text("run_id"),
		messageId: text("message_id"),
		kind: text("kind", { enum: TEDI_ARTIFACT_KIND_VALUES }).notNull(),
		name: text("name").notNull(),
		mimeType: text("mime_type"),
		uri: text("uri"),
		sizeBytes: integer("size_bytes"),
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		/** Null only for artifacts recorded before provenance classification existed. */
		accessClassification: text("access_classification", {
			enum: ["explicit_shareable", "source_derived", "runtime_private"],
		}),
		/** SHA-256 of exact immutable bytes or the canonical bundle manifest. */
		contentDigest: text("content_digest"),
		/** Exact governed Gadget execution that supplied source authority. */
		producerExecutionId: text("producer_execution_id"),
		/** Versioned OsDerivedAccessEnvelope JSON captured from that execution. */
		accessEnvelope: text("access_envelope"),
		/** Classified bodies remain unreadable until exact storage verification succeeds. */
		publicationState: text("publication_state", {
			enum: ["pending", "ready"],
		}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_tedi_artifacts_org").on(table.organizationId),
		index("idx_tedi_artifacts_tedi_created").on(table.tediId, table.createdAt),
		index("idx_tedi_artifacts_conversation").on(
			table.tediId,
			table.conversationId,
		),
		index("idx_tedi_artifacts_run").on(table.tediId, table.runId),
		index("idx_tedi_artifacts_kind").on(table.tediId, table.kind),
	],
);

export const tediArtifactContributionReceipts = sqliteTable(
	"tedi_artifact_contribution_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		artifactId: text("artifact_id")
			.notNull()
			.references(() => tediArtifacts.id, { onDelete: "cascade" }),
		producerRuntimeEventId: text("producer_runtime_event_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id").notNull(),
		contentDigest: text("content_digest").notNull(),
		observationDigest: text("observation_digest").notNull(),
		observations: text("observations", { mode: "json" })
			.$type<JsonValue[]>()
			.notNull(),
		completeness: text("completeness", {
			enum: ["observed_prefix", "unavailable"],
		}).notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_tedi_artifact_contribution_receipts_artifact").on(
			table.artifactId,
		),
		index("idx_tedi_artifact_contribution_receipts_tedi_created").on(
			table.organizationId,
			table.tediId,
			table.createdAt,
		),
	],
);
export type TediArtifact = typeof tediArtifacts.$inferSelect;
export type NewTediArtifact = typeof tediArtifacts.$inferInsert;
export type TediArtifactContributionReceipt =
	typeof tediArtifactContributionReceipts.$inferSelect;
export type NewTediArtifactContributionReceipt =
	typeof tediArtifactContributionReceipts.$inferInsert;
