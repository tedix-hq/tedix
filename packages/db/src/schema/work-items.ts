/**
 * Provider-neutral work coordination.
 *
 * Work Items are Tedix-owned issue threads. They persist accepted work across
 * conversations, TaskFlow runtime state, and external task/project providers.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { TaskContractTerms } from "@tedix/api-contract/schemas/task-contract-terms";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import type { WorkResourceReadGrant } from "@tedix/api-contract/schemas/work-readiness";
import { getColumns, sql } from "drizzle-orm";
import {
	customType,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { projects } from "./projects";
import { tediObjectives } from "./tedi-objectives";
import {
	WORK_EXECUTOR_TYPE_VALUES,
	WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES,
	WORK_ITEM_CLASS_VALUES,
	WORK_ITEM_COMMENT_AUTHOR_TYPE_VALUES,
	WORK_ITEM_DISPATCH_STATE_VALUES,
	WORK_ITEM_DISPOSITION_VALUES,
	WORK_ITEM_KIND_VALUES,
	WORK_ITEM_PRIORITY_VALUES,
	WORK_ITEM_RELATION_TYPE_VALUES,
	WORK_ITEM_RISK_LEVEL_VALUES,
} from "./work-item-enums";

export interface WorkItemAcceptanceContract {
	version: 1;
	taskContract?: TaskContractTerms;
	/** Plain-language statement of the accepted outcome; the current shape. */
	doneLooksLike?: string;
}

const acceptanceContractText = customType<{
	data: WorkItemAcceptanceContract | null;
	driverData: string;
}>({
	dataType: () => "text",
	toDriver: (value) => JSON.stringify(value),
	fromDriver(value) {
		// A corrupt contract must not prevent Drizzle from decoding the row.
		try {
			return JSON.parse(value);
		} catch {
			return null;
		}
	},
});

/**
 * A repository observation that is still open. This is the WHERE of
 * `idx_work_items_open_repository_observation_columns` and of the maintenance sweeps
 * that use it, word for word, because SQLite offers a partial index only to a
 * query that states the index's condition. Changing it needs a migration that
 * rebuilds the index.
 */
export const openRepositoryObservation = sql`repository_observer = 1 AND disposition NOT IN ('completed', 'cancelled')`;
/**
 * A repository observation waiting for a wake slot: deferred, never woken and
 * not reported. The WHERE of `idx_work_items_deferred_repository_wake_columns` and of
 * the read that uses it, word for word, for the same reason.
 */
export const deferredRepositoryWake = sql`repository_observer = 1 AND json_extract(metadata, '$.observerWakeDeferredAt') IS NOT NULL AND observer_woken_at IS NULL AND report IS NULL`;

/**
 * A repository observation that holds one of its project's wake slots while
 * its wake is recent: woken, not reported, and open or settled as an advisory
 * push. The WHERE of `idx_work_items_woken_repository_observation_columns` and of the
 * slot count that uses it, word for word, for the same reason. How recent the
 * wake is cannot be part of an index; the count tests it on these few rows.
 */
export const wokenRepositoryObservation = sql`repository_observer = 1 AND observer_woken_at IS NOT NULL AND report IS NULL AND (disposition IN ('proposed','accepted') OR (disposition = 'cancelled' AND json_extract(metadata, '$.settleReason') = 'advisory push observation'))`;

export const workItems = sqliteTable(
	"work_items",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		title: text("title").notNull(),
		description: text("description"),
		disposition: text("disposition", { enum: WORK_ITEM_DISPOSITION_VALUES })
			.notNull()
			.default("proposed"),
		workKind: text("work_kind", { enum: WORK_ITEM_KIND_VALUES })
			.notNull()
			.default("other"),
		riskLevel: text("risk_level", { enum: WORK_ITEM_RISK_LEVEL_VALUES })
			.notNull()
			.default("medium"),
		reviewPolicy: text("review_policy")
			.$type<WorkItemReviewPolicy>()
			.notNull()
			.default("check"),
		handedInAt: text("handed_in_at"),
		handedInAttemptId: text("handed_in_attempt_id"),
		reviewDueAt: text("review_due_at"),
		reviewWorkItemId: text("review_work_item_id"),
		reviewOfWorkItemId: text("review_of_work_item_id"),
		reviewRound: integer("review_round").notNull().default(0),
		acceptanceContract: acceptanceContractText("acceptance_contract"),
		requiredCapabilities: text("required_capabilities", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		requiredAuthorities: text("required_authorities", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		admissionSpecRevision: text("admission_spec_revision")
			.notNull()
			.default("legacy"),
		resourceReadGrants: text("resource_read_grants", { mode: "json" }).$type<
			WorkResourceReadGrant[]
		>(),
		// Retained so adding priority_level cannot cascade-delete Work history in D1.
		legacyPriority: text("priority").notNull().default("medium"),
		priority: text("priority_level", { enum: WORK_ITEM_PRIORITY_VALUES })
			.notNull()
			.default("normal"),
		accountableOwnerType: text("accountable_owner_type", {
			enum: WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES,
		}),
		accountableOwnerId: text("accountable_owner_id"),
		stewardType: text("steward_type", {
			enum: WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES,
		}),
		stewardId: text("steward_id"),
		reviewerType: text("reviewer_type", {
			enum: WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES,
		}),
		reviewerId: text("reviewer_id"),
		/** Retired reviewer lease; retained only for historical data review. */
		reviewerLeaseExpiresAt: text("reviewer_lease_expires_at"),
		objectiveId: text("objective_id").references(() => tediObjectives.id, {
			onDelete: "set null",
		}),
		workClass: text("work_class", { enum: WORK_ITEM_CLASS_VALUES }),
		purposeExceptionExpiresAt: text("purpose_exception_expires_at"),
		projectId: text("project_id").references(() => projects.id, {
			onDelete: "set null",
		}),
		/**
		 * Parent node in the work hierarchy. Deliberately TEXT with NO db FK:
		 * a db-level self-FK would force drizzle to recreate `work_items`, a
		 * destructive table rebuild. Parent integrity is enforced at the query layer
		 * (`queries/work-items/hierarchy.ts`: existence, same-org,
		 * containment, and cycle checks).
		 */
		parentWorkItemId: text("parent_work_item_id"),
		executorType: text("executor_type", { enum: WORK_EXECUTOR_TYPE_VALUES }),
		executorId: text("executor_id"),
		dispatchState: text("dispatch_state", {
			enum: WORK_ITEM_DISPATCH_STATE_VALUES,
		}),
		delegationDepth: integer("delegation_depth"),
		maxAttempts: integer("max_attempts"),
		rootWorkItemId: text("root_work_item_id"),
		rootGoal: text("root_goal"),
		/** Millionths of the parent contract's budget reserved for this Work. */
		budgetShareMicros: integer("budget_share_micros"),
		sourceSessionKey: text("source_session_key"),
		sourceIntentId: text("source_intent_id"),
		dueDate: text("due_date"),
		deadline: text("deadline"),
		startAt: text("start_at"),
		durationDays: integer("duration_days"),
		provenance: text("provenance", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.default({}),
		repositoryObserver: integer("repository_observer").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.repositoryObserver') END`,
			{ mode: "virtual" },
		),
		report: text("report").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.report') END`,
			{ mode: "virtual" },
		),
		observerWokenAt: text("observer_woken_at").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.observerWokenAt') END`,
			{ mode: "virtual" },
		),
		metadataExecutor: text("metadata_executor").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.executor') END`,
			{ mode: "virtual" },
		),
		metadataSource: text("metadata_source").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.source') END`,
			{ mode: "virtual" },
		),
		/** Root of a delegated child's tree (the root attempt budget check). */
		delegationRootId: text("delegation_root_id").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.childDelegation.rootId') END`,
			{ mode: "virtual" },
		),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		acceptedAt: text("accepted_at"),
		completedAt: text("completed_at"),
		cancelledAt: text("cancelled_at"),
		/** When a commit carrying this Work's trailer first reached the observed branch. */
		landedAt: text("landed_at"),
		version: integer("version").notNull().default(1),
	},
	(table) => [
		uniqueIndex("uniq_work_items_org_id").on(table.orgId, table.id),
		// Supersedes the bare `idx_work_items_org` (a strict prefix of this and of
		// several other org-leading indexes). The board list orders by created_at
		// DESC; org_id alone meant a temp B-tree over every item in the org.
		index("idx_work_items_metadata_executor").on(
			table.orgId,
			table.metadataExecutor,
			table.createdAt,
		),
		index("idx_work_items_metadata_source").on(
			table.orgId,
			table.metadataSource,
			table.createdAt,
		),
		index("idx_work_items_observer_report_woken").on(
			table.orgId,
			table.projectId,
			table.repositoryObserver,
			table.report,
			table.observerWokenAt,
		),
		index("idx_work_items_deadline").on(table.deadline),
		index("idx_work_items_due_date").on(table.dueDate),
		index("idx_work_items_org_created").on(table.orgId, table.createdAt),
		index("idx_work_items_stale_delegation")
			.on(
				table.disposition,
				sql`COALESCE(${table.updatedAt}, ${table.createdAt})`,
				table.orgId,
				table.id,
			)
			.where(
				sql`json_extract(${table.provenance}, '$.source') = 'kernelRuntime.directDelegation'`,
			),
		index("idx_work_items_lane_executor").on(
			table.orgId,
			table.disposition,
			table.executorType,
			table.executorId,
			table.createdAt,
			table.id,
		),
		// Keep held lanes out of both dispatcher polling and health checks.
		index("idx_work_items_lane_ready")
			.on(
				table.orgId,
				table.disposition,
				table.executorType,
				table.executorId,
				table.createdAt,
				table.id,
			)
			.where(sql`${table.dispatchState} = 'ready'`),
		index("idx_work_items_org_kind_risk").on(
			table.orgId,
			table.workKind,
			table.riskLevel,
		),
		index("idx_work_items_project").on(table.projectId),
		index("idx_work_items_org_project_created").on(
			table.orgId,
			table.projectId,
			table.createdAt,
		),
		index("idx_work_items_org_project_disposition").on(
			table.orgId,
			table.projectId,
			table.disposition,
		),
		index("idx_work_items_parent").on(table.parentWorkItemId),
		// Delegated children by root; partial, only delegated items.
		index("idx_work_items_delegation_root")
			.on(table.orgId, table.delegationRootId)
			.where(sql`delegation_root_id IS NOT NULL`),
		index("idx_work_items_accountable_owner").on(
			table.orgId,
			table.accountableOwnerType,
			table.accountableOwnerId,
		),
		// One owner's Work in one disposition, newest first, for an owner of any
		// type. Partial on purpose: SQLite may use it only when a query names the
		// owner, so it is never an alternative for a lookup by organization and
		// id. The same columns without the WHERE were chosen for exactly such a
		// lookup and walked the organization (commitment-wakes.test.ts).
		index("idx_work_items_owner_list")
			.on(
				table.orgId,
				table.accountableOwnerId,
				table.disposition,
				table.createdAt,
				table.id,
			)
			.where(sql`${table.accountableOwnerId} IS NOT NULL`),
		// The repository observer's maintenance tick looks across every
		// organization for open observations (overdue red incidents, aged
		// pushes) and for pushes waiting for a wake slot. Almost every
		// observation is a settled commit watch, so without these two the tick
		// walked the whole table three times. No other read states their WHERE.
		index("idx_work_items_open_repository_observation_columns")
			.on(table.createdAt, table.id)
			.where(openRepositoryObservation),
		index("idx_work_items_deferred_repository_wake_columns")
			.on(table.createdAt, table.id)
			.where(deferredRepositoryWake),
		// Taking a wake slot counts the project's woken, unreported
		// observations. Without this the count read every Work Item of the
		// project. No other read states its WHERE.
		index("idx_work_items_woken_repository_observation_columns")
			.on(table.orgId, table.projectId, table.id)
			.where(wokenRepositoryObservation),
		index("idx_work_items_objective").on(table.objectiveId),
		index("idx_work_items_org_objective").on(table.orgId, table.objectiveId),
		index("idx_work_items_org_class").on(table.orgId, table.workClass),
		index("idx_work_items_source_intent").on(table.sourceIntentId),
		uniqueIndex("uniq_work_items_org_source_intent").on(
			table.orgId,
			table.sourceIntentId,
		),
	],
);

/**
 * How many Work Items an organization has. Database triggers
 * (`WORK_ITEM_ORG_COUNT_TRIGGERS`) keep `total` equal to the organization's
 * rows on every insert, delete and move between organizations, including
 * cascade deletes and writes that bypass the query helpers. The unfiltered
 * Work list reads its total here instead of counting every row.
 */
export const workItemOrgCounts = sqliteTable("work_item_org_counts", {
	orgId: text("org_id")
		.primaryKey()
		.references(() => organizations.id, { onDelete: "cascade" }),
	total: integer("total").notNull().default(0),
});

/** Contentless substring index; only candidates are read from it, never titles. */
export const WORK_ITEM_TITLE_SEARCH_DDL = [
	`CREATE VIRTUAL TABLE work_item_title_search USING fts5(title, content='', tokenize='trigram case_sensitive 1');`,
	`CREATE TRIGGER work_item_title_search_insert AFTER INSERT ON work_items
BEGIN
  INSERT INTO work_item_title_search(rowid, title) VALUES (NEW.rowid, lower(NEW.title));
END;`,
	`CREATE TRIGGER work_item_title_search_delete AFTER DELETE ON work_items
BEGIN
  INSERT INTO work_item_title_search(work_item_title_search, rowid, title) VALUES ('delete', OLD.rowid, lower(OLD.title));
END;`,
	`CREATE TRIGGER work_item_title_search_update AFTER UPDATE ON work_items
WHEN OLD.title != NEW.title OR OLD.rowid != NEW.rowid
BEGIN
  INSERT INTO work_item_title_search(work_item_title_search, rowid, title) VALUES ('delete', OLD.rowid, lower(OLD.title));
  INSERT INTO work_item_title_search(rowid, title) VALUES (NEW.rowid, lower(NEW.title));
END;`,
] as const;

/**
 * The triggers behind `work_item_org_counts`, as their migration created
 * them. Drizzle does not model triggers: tests that build `work_items` from
 * the schema add these, and a test compares them with the migrated database.
 */
export const WORK_ITEM_ORG_COUNT_TRIGGERS = [
	`CREATE TRIGGER work_item_org_counts_insert AFTER INSERT ON work_items
BEGIN
  INSERT INTO work_item_org_counts (org_id, total) VALUES (NEW.org_id, 1)
  ON CONFLICT(org_id) DO UPDATE SET total = total + 1;
END;`,
	`CREATE TRIGGER work_item_org_counts_delete AFTER DELETE ON work_items
BEGIN
  UPDATE work_item_org_counts SET total = total - 1 WHERE org_id = OLD.org_id;
END;`,
	`CREATE TRIGGER work_item_org_counts_move AFTER UPDATE OF org_id ON work_items
WHEN OLD.org_id != NEW.org_id
BEGIN
  UPDATE work_item_org_counts SET total = total - 1 WHERE org_id = OLD.org_id;
  INSERT INTO work_item_org_counts (org_id, total) VALUES (NEW.org_id, 1)
  ON CONFLICT(org_id) DO UPDATE SET total = total + 1;
END;`,
] as const;

/**
 * The columns a Work Item row is read and returned with. Generated columns exist for
 * WHERE, ORDER BY and indexes only: select and `returning()` through this, never
 * the whole table, so they do not reach a caller or an API response.
 */
export const {
	legacyPriority: _legacyPriority,
	repositoryObserver: _repositoryObserver,
	report: _report,
	observerWokenAt: _observerWokenAt,
	metadataExecutor: _metadataExecutor,
	metadataSource: _metadataSource,
	delegationRootId: _delegationRootId,
	resourceReadGrants: _resourceReadGrants,
	...workItemStoredColumns
} = getColumns(workItems);

export type WorkItem = Omit<
	typeof workItems.$inferSelect,
	| "legacyPriority"
	| "reviewerLeaseExpiresAt"
	| "repositoryObserver"
	| "report"
	| "observerWokenAt"
	| "metadataExecutor"
	| "metadataSource"
	| "delegationRootId"
	| "resourceReadGrants"
>;
export type NewWorkItem = Omit<
	typeof workItems.$inferInsert,
	"reviewerLeaseExpiresAt"
>;

export const workItemComments = sqliteTable(
	"work_item_comments",
	{
		id: text("id").primaryKey(),
		workItemId: text("work_item_id")
			.notNull()
			.references(() => workItems.id, { onDelete: "cascade" }),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		authorType: text("author_type", {
			enum: WORK_ITEM_COMMENT_AUTHOR_TYPE_VALUES,
		}).notNull(),
		authorId: text("author_id"),
		body: text("body").notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.default({}),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		index("idx_work_item_comments_work_item").on(table.workItemId),
		index("idx_work_item_comments_org").on(table.orgId),
		index("idx_work_item_comments_page").on(
			table.orgId,
			table.workItemId,
			table.createdAt,
			table.id,
		),
	],
);

export type WorkItemComment = typeof workItemComments.$inferSelect;
export type NewWorkItemComment = typeof workItemComments.$inferInsert;

export const workItemRelations = sqliteTable(
	"work_item_relations",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		fromWorkItemId: text("from_work_item_id")
			.notNull()
			.references(() => workItems.id, { onDelete: "cascade" }),
		toWorkItemId: text("to_work_item_id")
			.notNull()
			.references(() => workItems.id, { onDelete: "cascade" }),
		relationType: text("relation_type", {
			enum: WORK_ITEM_RELATION_TYPE_VALUES,
		}).notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.default({}),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		index("idx_work_item_relations_org").on(table.orgId),
		index("idx_work_item_relations_to").on(table.toWorkItemId),
		uniqueIndex("uniq_work_item_relation").on(
			table.fromWorkItemId,
			table.toWorkItemId,
			table.relationType,
		),
	],
);

export type WorkItemRelation = typeof workItemRelations.$inferSelect;
export type NewWorkItemRelation = typeof workItemRelations.$inferInsert;
