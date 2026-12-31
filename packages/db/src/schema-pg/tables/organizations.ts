/** Organization policy, identities and users. */
import type { policyPacks as d1PolicyPacks } from "../../schema/control-plane-policy-packs";
import type { OrganizationStorageSource } from "../../schema/deletion-inventory";
import type {
	PrincipalIdentityStatus,
	PrincipalType,
} from "../../schema/principal-identities";
import type { roleTemplates as d1RoleTemplates } from "../../schema/role-templates";
import { organizations } from "./access";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DeletionInventorySourceResult } from "@tedix/api-contract/schemas/deletion-inventory";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const memberJoinNotices = pgTable(
	"member_join_notices",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		inviterId: text("inviter_id").notNull(),
		memberName: text("member_name").notNull(),
		joinedAt: text("joined_at").notNull(),
	},
	(t) => [
		index("idx_member_join_notices_reader").on(
			t.organizationId,
			t.inviterId,
			t.joinedAt,
		),
	],
);

export const organizationPurposeCharters = pgTable(
	"organization_purpose_charters",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status", { enum: ["active", "superseded"] })
			.notNull()
			.default("active"),
		purpose: text("purpose").notNull(),
		principles: jsonb("principles").$type<string[]>().notNull().default([]),
		strategicTheses: jsonb("strategic_theses")
			.$type<string[]>()
			.notNull()
			.default([]),
		nonGoals: jsonb("non_goals").$type<string[]>().notNull().default([]),
		evidenceRefs: jsonb("evidence_refs")
			.$type<string[]>()
			.notNull()
			.default([]),
		reviewCadenceDays: bigint("review_cadence_days", { mode: "number" })
			.notNull()
			.default(30),
		revisionReason: text("revision_reason").notNull(),
		createdByUserId: text("created_by_user_id"),
		createdAt: text("created_at").notNull(),
		activatedAt: text("activated_at").notNull(),
		supersededAt: text("superseded_at"),
	},
	(t) => [
		uniqueIndex("uniq_org_purpose_version").on(t.orgId, t.version),
		uniqueIndex("uniq_org_purpose_active")
			.on(t.orgId)
			.where(sql`${t.status} = 'active'`),
		index("idx_org_purpose_history").on(t.orgId, t.createdAt),
		foreignKey({
			name: "organization_purpose_charters_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const organizationSecrets = pgTable(
	"organization_secrets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		encryptedValue: text("encrypted_value").notNull(),
		hint: text("hint"),
		keyVersion: bigint("key_version", { mode: "number" }).notNull().default(1),
		createdBy: text("created_by"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("org_secret_unique").on(t.organizationId, t.name),
		foreignKey({
			name: "organization_secrets_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const policyPacks = pgTable(
	"policy_packs",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		organizationId: text("organization_id"),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		scope: text("scope")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["scope"]>>()
			.notNull()
			.default("organization"),
		target: text("target")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["target"]>>()
			.notNull()
			.default("shared"),
		status: text("status")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["status"]>>()
			.notNull()
			.default("draft"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		supersedesRevisionId: text("supersedes_revision_id"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by"),
		definition: jsonb("definition")
			.$type<NonNullable<(typeof d1PolicyPacks.$inferSelect)["definition"]>>()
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
		uniqueIndex("uniq_policy_packs_scope_slug_version").on(
			t.scope,
			t.slug,
			t.version,
		),
		index("idx_policy_packs_org").on(t.organizationId),
		index("idx_policy_packs_status").on(t.status),
		index("idx_policy_packs_target").on(t.target),
		index("idx_policy_packs_family").on(t.scope, t.slug, t.version),
		foreignKey({
			name: "policy_packs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "policy_packs_supersedes_revision_id_policy_packs_id_fk",
			columns: [t.supersedesRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "policy_packs_rollback_of_revision_id_policy_packs_id_fk",
			columns: [t.rollbackOfRevisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const principalIdentities = pgTable(
	"principal_identities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id"),
		principalType: text("principal_type").$type<PrincipalType>().notNull(),
		principalId: text("principal_id").notNull(),
		provider: text("provider").notNull(),
		issuer: text("issuer").notNull(),
		subject: text("subject").notNull(),
		status: text("status")
			.$type<PrincipalIdentityStatus>()
			.notNull()
			.default("active"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		lastVerifiedAt: text("last_verified_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_principal_identity_external").on(
			t.provider,
			t.issuer,
			t.subject,
		),
		uniqueIndex("uniq_principal_identity_canonical").on(
			t.principalType,
			t.principalId,
			t.provider,
			t.issuer,
			t.subject,
		),
		index("idx_principal_identity_subject").on(t.subject),
		index("idx_principal_identity_principal").on(
			t.principalType,
			t.principalId,
			t.status,
		),
		index("idx_principal_identity_org").on(
			t.organizationId,
			t.principalType,
			t.status,
		),
		foreignKey({
			name: "principal_identities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const roleTemplates = pgTable(
	"role_templates",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id"),
		key: text("key").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		persona: text("persona").notNull(),
		standingObjectives: jsonb("standing_objectives")
			.$type<
				NonNullable<(typeof d1RoleTemplates.$inferSelect)["standingObjectives"]>
			>()
			.notNull()
			.default([]),
		tags: jsonb("tags")
			.$type<NonNullable<(typeof d1RoleTemplates.$inferSelect)["tags"]>>()
			.notNull()
			.default([]),
		capabilityProfile: text("capability_profile")
			.$type<
				NonNullable<(typeof d1RoleTemplates.$inferSelect)["capabilityProfile"]>
			>()
			.notNull()
			.default("standard"),
		cronTemplateNames: jsonb("cron_template_names")
			.$type<
				NonNullable<(typeof d1RoleTemplates.$inferSelect)["cronTemplateNames"]>
			>()
			.notNull()
			.default([]),
		metadata: jsonb("metadata")
			.$type<NonNullable<(typeof d1RoleTemplates.$inferSelect)["metadata"]>>()
			.notNull()
			.default({}),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at"),
		archivedAt: text("archived_at"),
	},
	(t) => [
		uniqueIndex("uniq_role_templates_org_key").on(t.orgId, t.key),
		foreignKey({
			name: "role_templates_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const userConfigs = pgTable(
	"user_configs",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		userId: text("user_id").notNull(),
		namespace: text("namespace").notNull(),
		key: text("key").notNull(),
		value: jsonb("value").$type<Record<string, JsonValue>>().notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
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
		uniqueIndex("uniq_user_configs_user_namespace_key").on(
			t.userId,
			t.namespace,
			t.key,
		),
		index("idx_user_configs_namespace").on(t.namespace),
	],
);
export const users = pgTable(
	"users",
	{
		id: text("id").primaryKey(),
		email: text("email").notNull(),
		name: text("name"),
		/** Tedix made the name from the address; nobody gave it. */
		nameMadeUp: boolean("name_made_up").notNull().default(false),
		avatarUrl: text("avatar_url"),
		profileRevision: bigint("profile_revision", { mode: "number" })
			.notNull()
			.default(1),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		lastLoginAt: text("last_login_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_users_email").on(t.email),
		index("idx_users_last_login").on(t.lastLoginAt),
	],
);
export const organizationResidencyPolicies = pgTable(
	"organization_residency_policies",
	{
		organizationId: text("organization_id").primaryKey(),
		mode: text("mode", { enum: ["unrestricted", "eu"] }).notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		updatedAt: text("updated_at").notNull(),
		updatedBy: text("updated_by").notNull(),
	},
	(t) => [
		foreignKey({
			name: "organization_residency_policies_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const residencyExecutionReceipts = pgTable(
	"residency_execution_receipts",
	{
		executionId: text("execution_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		policyRevision: bigint("policy_revision", { mode: "number" }).notNull(),
		memberKey: text("member_key").notNull(),
		poolRevision: bigint("pool_revision", { mode: "number" }).notNull(),
		providerOrigin: text("provider_origin").notNull(),
		evidenceRef: text("evidence_ref").notNull(),
		credentialRef: text("credential_ref").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [],
);
export const residencyProviderVersions = pgTable(
	"residency_provider_versions",
	{
		id: text("id").primaryKey(),
		memberKey: text("member_key").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		config: jsonb("config").notNull(),
		publishedAt: text("published_at").notNull(),
		publishedBy: text("published_by").notNull(),
	},
	(t) => [
		uniqueIndex("residency_provider_version").on(t.memberKey, t.revision),
	],
);
export const deletionInventorySources = pgTable(
	"deletion_inventory_sources",
	{
		organizationId: text("organization_id").notNull(),
		ownerKind: text("owner_kind").$type<"organization" | "tedi">().notNull(),
		ownerId: text("owner_id").notNull(),
		operationId: text("operation_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		source: text("source")
			.$type<DeletionInventorySourceResult["source"]>()
			.notNull(),
		status: text("status").$type<"recorded" | "retryable">().notNull(),
		result: jsonb("result").$type<DeletionInventorySourceResult>().notNull(),
	},
	(t) => [
		primaryKey({
			columns: [
				t.organizationId,
				t.ownerKind,
				t.ownerId,
				t.operationId,
				t.version,
				t.source,
			],
		}),
	],
);
export const organizationStorageReceipts = pgTable(
	"organization_storage_receipts",
	{
		organizationId: text("organization_id").notNull(),
		source: text("source").$type<OrganizationStorageSource>().notNull(),
		target: text("target").notNull(),
		completedAt: text("completed_at").notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.source, t.target] })],
);
