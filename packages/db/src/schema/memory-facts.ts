import { MEMORY_FACT_TYPES } from "@tedix/api-contract/constants/enums";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
	unique,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

export const memoryDomains = sqliteTable(
	"memory_domains",
	{
		id: text("id").primaryKey(),

		// Multi-tenant scope
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),

		name: text("name").notNull(), // e.g., "drizzle", "cloudflare", "product"
		parentId: text("parent_id"), // self-referential for hierarchy
		description: text("description"),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		unique("uniq_domain_org_name").on(table.organizationId, table.name),
		index("idx_memory_domains_parent").on(table.parentId),
	],
);

export type FactPriority = "core" | "active" | "background";

export const FACT_PRIORITIES = ["core", "active", "background"] as const;

export type FactVisibility = "private" | "shared" | "org";

export const FACT_VISIBILITIES = ["private", "shared", "org"] as const;

export type MemoryScope = "org" | "tedi" | "kernel" | "session" | "graph";

export const MEMORY_SCOPES = [
	"org",
	"tedi",
	"kernel",
	"session",
	"graph",
] as const;

export type MemoryUsePolicy =
	| "can_use_as_instruction"
	| "can_use_as_evidence"
	| "requires_user_confirmation"
	| "do_not_inject_automatically";

export const MEMORY_USE_POLICIES = [
	"can_use_as_instruction",
	"can_use_as_evidence",
	"requires_user_confirmation",
	"do_not_inject_automatically",
] as const;

export type MemoryReviewStatus =
	| "pending"
	| "confirmed"
	| "evidence_only"
	| "restricted"
	| "stale"
	| "disputed"
	| "rejected"
	| "superseded";

export const MEMORY_REVIEW_STATUSES = [
	"pending",
	"confirmed",
	"evidence_only",
	"restricted",
	"stale",
	"disputed",
	"rejected",
	"superseded",
] as const;

/**
 * Fact types:
 * - technical: code patterns, API quirks, configuration gotchas
 * - strategic: business decisions, positioning, competitive insights
 * - pattern: recurring bugs, anti-patterns, best practices
 * - decision: architecture/design decisions with rationale
 * - preference: user preferences, communication style
 * - feedback: direct user feedback, corrections
 * - procedural: how-to knowledge, workflow steps
 * - episode: structured episodic record (session/task with outcome)
 */
export const memoryFacts = sqliteTable(
	"memory_facts",
	{
		id: text("id").primaryKey(),

		// Multi-tenant scope
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),

		// Optional tedi scope (null = org-wide fact)
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "cascade",
		}),

		// Knowledge domain
		domainId: text("domain_id").references(() => memoryDomains.id, {
			onDelete: "set null",
		}),

		// The actual knowledge
		content: text("content").notNull(),
		summary: text("summary"), // Optional short summary for quick recall

		// Classification
		factType: text("fact_type", { enum: MEMORY_FACT_TYPES }).notNull(),

		// Confidence scoring (0.0 to 1.0)
		// Decays over time, boosted by verification/usage
		confidence: real("confidence").notNull().default(0.8),

		// Bi-temporal validity
		// validFrom: when the fact became true in the real world
		// validTo: when it stopped being true (null = still valid)
		validFrom: text("valid_from").default(sql`(CURRENT_TIMESTAMP)`),
		validTo: text("valid_to"), // null = currently valid; set on contradiction

		// Fact lifecycle status: probation → active → archived
		// New facts enter "probation" — promoted to "active" after validation
		status: text("status", {
			enum: ["probation", "active"],
		}).default("active"),

		// Source tracking
		source: text("source"), // structured URI: "doc://docs/mcp/runtime.md", "api://klarna/search", "conversation://session-123"
		sourceSessionId: text("source_session_id"), // Which conversation produced this fact
		sourceUrl: text("source_url"), // If from external source
		sourceHash: text("source_hash"), // SHA-256 hash of source content at learn time (for change detection)

		// Rebuildable semantic-projection reference. D1 remains canonical;
		// Cloudflare Agent Memory sessions use the deterministic fact ID.
		embeddingId: text("embedding_id"),

		// Learning governance
		topicKey: text("topic_key"), // stable state key, e.g. org:slug.connector.firecrawl.credential_state
		memoryScope: text("memory_scope", {
			enum: ["org", "tedi", "kernel", "session", "graph"],
		}).default("tedi"),
		usePolicy: text("use_policy", {
			enum: [
				"can_use_as_instruction",
				"can_use_as_evidence",
				"requires_user_confirmation",
				"do_not_inject_automatically",
			],
		}).default("can_use_as_evidence"),
		reviewStatus: text("review_status", {
			enum: [
				"pending",
				"confirmed",
				"evidence_only",
				"restricted",
				"stale",
				"disputed",
				"rejected",
				"superseded",
			],
		}).default("pending"),

		// Metadata (flexible JSON for domain-specific data)
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),

		// Priority (core = protected from decay, active = default, background = deprioritized)
		priority: text("priority", {
			enum: ["core", "active", "background"],
		}).default("active"),

		// Visibility (private = tedi-only, shared = all tedis, org = org-wide baseline)
		visibility: text("visibility", {
			enum: ["private", "shared", "org"],
		}).default("private"),
		promotedFrom: text("promoted_from"), // fact ID this was promoted from
		promotedAt: text("promoted_at"),

		// Lifecycle
		lastVerifiedAt: text("last_verified_at"), // When fact was last confirmed true
		lastAccessedAt: text("last_accessed_at"), // When fact was last retrieved
		accessCount: integer("access_count").notNull().default(0),
		usageCount: integer("usage_count").notNull().default(0),
		archivedAt: text("archived_at"), // Soft delete — moved to cold storage

		// Timestamps
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		// Serves `getTopPlatformFacts`, which runs on every Home turn. The three
		// leading columns are all equality-constrained (`archived_at IS NULL`
		// counts), so SQLite can walk the remaining two in index order and stop at
		// the LIMIT instead of sorting the organization's entire fact set. This
		// only works because the caller asks for ONE priority per query -- a
		// `CASE`/`OR` over priority reintroduces the temp B-tree even with this
		// index present, which is why the index and the split query ship together.
		index("idx_memory_facts_priority_rank").on(
			table.organizationId,
			table.priority,
			table.archivedAt,
			table.confidence,
			table.lastAccessedAt,
		),
		// `idx_memory_facts_org` (organization_id) and `idx_memory_facts_tedi`
		// (tedi_id) were strict prefixes of indexes that already existed, so every
		// seek they served was served identically by a longer one; they only cost
		// write amplification on the platform's hottest table.
		index("idx_memory_facts_domain").on(table.domainId),
		index("idx_memory_facts_type").on(table.factType),
		index("idx_memory_facts_source").on(table.source),
		// Citation backfill and legacy recall page one org's consolidation facts by
		// id; the source-only index read every org's rows and sorted them.
		index("idx_memory_facts_org_source_id").on(
			table.organizationId,
			table.source,
			table.id,
		),
		// No single-column index on archived_at or valid_to: both are mostly NULL,
		// D1's statistics rate `IS NULL` on them as a two-row seek, and the
		// planner then walked every organization's live facts and sorted them
		// (64k rows per confidence-ordered search on 2026-10-22). The two rank
		// indexes below carry both columns behind the organization instead.
		//
		// Confidence-ordered fact search with a fact type (every Home turn reads
		// the tedi's preferences). All columns before `confidence` are equalities
		// (`IS NULL` counts), so SQLite walks the index in ORDER BY order and stops
		// at the LIMIT. It also replaces the `(organization_id, fact_type)` prefix.
		index("idx_memory_facts_org_type_rank").on(
			table.organizationId,
			table.factType,
			table.archivedAt,
			table.validTo,
			table.confidence,
			table.lastAccessedAt,
			table.createdAt,
		),
		// The same ordering without a fact type, and the bounded live-fact count.
		index("idx_memory_facts_org_live_rank").on(
			table.organizationId,
			table.archivedAt,
			table.validTo,
			table.confidence,
			table.lastAccessedAt,
			table.createdAt,
		),
		index("idx_memory_facts_org_recall_time").on(
			table.organizationId,
			sql`datetime(coalesce(${table.validFrom}, ${table.createdAt}))`,
		),
		index("idx_memory_facts_org_recall_until").on(
			table.organizationId,
			sql`datetime(${table.validTo})`,
		),
		index("idx_memory_facts_status").on(table.status),
		// Same-domain linkage lookup (countLinkableSameDomainFacts) on every
		// learned fact: the newest live facts of one domain. All columns before
		// `created_at` are equalities (`IS NULL` counts), so SQLite walks the
		// index in ORDER BY order and stops at the LIMIT. Over
		// (organization_id, domain_id) alone it read and sorted every fact of
		// the domain: 87k rows per call on 19 Nov 2026.
		index("idx_memory_facts_org_domain_live").on(
			table.organizationId,
			table.domainId,
			table.archivedAt,
			table.validTo,
			table.createdAt,
		),
		index("idx_memory_facts_topic_key").on(
			table.organizationId,
			table.topicKey,
		),
		// Approved lesson list (listApprovedAgentLessons) on every agent prompt:
		// a topic-key range over only the organization's confirmed live facts.
		// Over idx_memory_facts_topic_key it walked every lesson, including
		// pending, archived and superseded ones: ~640 rows per call for ~57
		// returned on 19 Nov 2026. The query states these predicates as
		// literals; a bound value would keep SQLite off a partial index.
		index("idx_memory_facts_org_confirmed_lessons")
			.on(table.organizationId, table.topicKey)
			.where(
				sql`review_status = 'confirmed' AND status = 'active' AND archived_at IS NULL AND valid_to IS NULL`,
			),
		// Content-hash dedup before every learned fact (findFactBySourceHash).
		// Without it the lookup walked the organization's live facts: 30k rows
		// and about 0.3 s per call on 16 Nov 2026. Partial on purpose: SQLite may
		// use it only when a query names the hash, so no other read of this
		// table can be planned onto it.
		index("idx_memory_facts_org_source_hash")
			.on(table.organizationId, table.sourceHash)
			.where(sql`source_hash IS NOT NULL`),
		index("idx_memory_facts_flywheel_created").on(
			table.organizationId,
			table.tediId,
			table.createdAt,
		),
		index("idx_memory_facts_flywheel_accessed").on(
			table.organizationId,
			table.lastAccessedAt,
		),
		index("idx_memory_facts_flywheel_updated").on(
			table.organizationId,
			table.updatedAt,
		),
		// Personal card-style rules: private, confirmed, instruction-grade facts
		// newest first. Over (organization_id, updated_at) the read walked every
		// fact of the tenant (64k rows, ~2 s per call on 23 Oct 2026).
		index("idx_memory_facts_visibility_policy_updated").on(
			table.organizationId,
			table.visibility,
			table.reviewStatus,
			table.usePolicy,
			table.updatedAt,
		),
		index("memory_facts_tedi_domain_idx").on(table.tediId, table.domainId),
		// Expertise recount: count and average confidence of one tedi's live
		// facts in one domain from the index alone (through the org+domain
		// index it read every tedi's facts in the domain, 58k rows per call).
		index("idx_memory_facts_expertise_live")
			.on(table.organizationId, table.tediId, table.domainId, table.confidence)
			.where(sql`archived_at IS NULL`),
		// Cover the bounded current-fact sample, including all ordering ties.
		index("idx_memory_facts_org_current_sample")
			.on(table.organizationId, table.updatedAt, table.createdAt, table.id)
			.where(sql`archived_at IS NULL AND valid_to IS NULL`),
		// Projection lifecycle sample: the newest ended or archived facts of one
		// organization, in order, without reading its current facts (109k rows
		// per check for the largest organization on 2026-11-12).
		index("idx_memory_facts_org_lifecycle")
			.on(table.organizationId, sql`COALESCE(updated_at, created_at)`, table.id)
			.where(sql`valid_to IS NOT NULL OR archived_at IS NOT NULL`),
	],
);

/**
 * How many memory facts an organization has in this database. Database
 * triggers (`MEMORY_FACT_ORG_COUNT_TRIGGERS`) keep `total` equal to the
 * organization's rows on every insert and delete, including cascade deletes
 * and writes that bypass the query helpers. The graph projection check reads
 * its fact count here instead of counting every fact.
 */
export const memoryFactOrgCounts = sqliteTable("memory_fact_org_counts", {
	organizationId: text("organization_id")
		.primaryKey()
		.references(() => organizations.id, { onDelete: "cascade" }),
	total: integer("total").notNull().default(0),
});

/**
 * The triggers behind `memory_fact_org_counts`, as their migration created
 * them. Drizzle does not model triggers: tests that build `memory_facts` from
 * the schema add these, and a test compares them with the migrated database.
 */
export const MEMORY_FACT_ORG_COUNT_TRIGGERS = [
	`CREATE TRIGGER memory_fact_org_counts_insert AFTER INSERT ON memory_facts
BEGIN
  INSERT INTO memory_fact_org_counts (organization_id, total) VALUES (NEW.organization_id, 1)
  ON CONFLICT(organization_id) DO UPDATE SET total = total + 1;
END;`,
	`CREATE TRIGGER memory_fact_org_counts_delete AFTER DELETE ON memory_facts
BEGIN
  UPDATE memory_fact_org_counts SET total = total - 1 WHERE organization_id = OLD.organization_id;
END;`,
	`CREATE TRIGGER memory_fact_org_counts_move AFTER UPDATE OF organization_id ON memory_facts
WHEN OLD.organization_id != NEW.organization_id
BEGIN
  UPDATE memory_fact_org_counts SET total = total - 1 WHERE organization_id = OLD.organization_id;
  INSERT INTO memory_fact_org_counts (organization_id, total) VALUES (NEW.organization_id, 1)
  ON CONFLICT(organization_id) DO UPDATE SET total = total + 1;
END;`,
] as const;

export type MemoryDomain = typeof memoryDomains.$inferSelect;
export type NewMemoryDomain = typeof memoryDomains.$inferInsert;

export type MemoryFact = typeof memoryFacts.$inferSelect;
export type NewMemoryFact = typeof memoryFacts.$inferInsert;
