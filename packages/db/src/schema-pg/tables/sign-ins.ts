/** Kept browser sign-ins and personal agent sessions. */
import type { embeddedContactUsers as d1EmbeddedContactUsers } from "../../schema/provider-installations";
import { organizations } from "./access";
import { providerInstallations } from "./routing";
import { tedis } from "./tedis";
import {
	bigint,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const embeddedContactUsers = pgTable(
	"embedded_contact_users",
	{
		installationId: text("installation_id").notNull(),
		hostUserId: text("host_user_id").notNull(),
		name: text("name"),
		email: text("email"),
		role: text("role"),
		customAttributes: jsonb("custom_attributes")
			.$type<
				NonNullable<
					(typeof d1EmbeddedContactUsers.$inferSelect)["customAttributes"]
				>
			>()
			.notNull()
			.default({}),
		firstSeenAt: text("first_seen_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
	},
	(t) => [
		primaryKey({ columns: [t.installationId, t.hostUserId] }),
		index("idx_embedded_contact_email").on(t.installationId, t.email),
		foreignKey({
			name: "embedded_contact_users_installation_id_provider_installations_i",
			columns: [t.installationId],
			foreignColumns: [providerInstallations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const authContextCacheState = pgTable(
	"auth_context_cache_state",
	{
		id: bigint("id", { mode: "number" }).primaryKey(),
		version: text("version").notNull(),
	},
	(t) => [],
);
export const personalResourceDelegations = pgTable(
	"personal_resource_delegations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		tediId: text("tedi_id").notNull(),
		skillId: text("skill_id").notNull(),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		connectionInstanceId: text("connection_instance_id").notNull(),
		providerId: text("provider_id").notNull(),
		resourceType: text("resource_type").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		accountSubject: text("account_subject").notNull(),
		grantFingerprint: text("grant_fingerprint").notNull(),
		requiredScopes: jsonb("required_scopes").$type<string[]>().notNull(),
		operations: jsonb("operations").$type<string[]>().notNull(),
		toolIds: jsonb("tool_ids").$type<string[]>().notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
	},
	(t) => [
		index("personal_resource_delegations_owner_org_idx").on(
			t.organizationId,
			t.ownerUserId,
		),
		index("personal_resource_delegations_tedi_idx").on(
			t.organizationId,
			t.tediId,
		),
	],
);
export const oidcSessions = pgTable(
	"oidc_sessions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		kind: text("kind", { enum: ["login", "session"] }).notNull(),
		configDigest: text("config_digest").notNull(),
		verifier: text("verifier"),
		nonce: text("nonce"),
		subject: text("subject"),
		scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
	},
	(t) => [
		index("idx_oidc_sessions_expiry").on(t.expiresAt),
		foreignKey({
			name: "oidc_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentClientRates = pgTable(
	"personal_agent_client_rates",
	{
		organizationId: text("organization_id").notNull(),
		clientId: text("client_id").notNull(),
		windowStart: bigint("window_start", { mode: "number" }).notNull(),
		requests: bigint("requests", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.clientId] }),
		foreignKey({
			name: "personal_agent_client_rates_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentDeviceGrants = pgTable(
	"personal_agent_device_grants",
	{
		organizationId: text("organization_id").notNull(),
		deviceDigest: text("device_digest").notNull(),
		userDigest: text("user_digest").notNull(),
		clientId: text("client_id").notNull(),
		consent: text("consent").notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		nextPollAt: bigint("next_poll_at", { mode: "number" }).notNull(),
		pollInterval: bigint("poll_interval", { mode: "number" }).notNull(),
		decidedAt: bigint("decided_at", { mode: "number" }),
		subject: text("subject"),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.deviceDigest] }),
		uniqueIndex("personal_agent_device_grants_user").on(
			t.organizationId,
			t.userDigest,
		),
		index("personal_agent_device_grants_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "personal_agent_device_grants_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentOAuthClaims = pgTable(
	"personal_agent_oauth_claims",
	{
		organizationId: text("organization_id").notNull(),
		digest: text("digest").notNull(),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.digest] }),
		index("personal_agent_oauth_claims_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "personal_agent_oauth_claims_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentRefreshGrants = pgTable(
	"personal_agent_refresh_grants",
	{
		organizationId: text("organization_id").notNull(),
		id: text("id").notNull(),
		generation: bigint("generation", { mode: "number" }).notNull().default(0),
		expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		revokedAt: bigint("revoked_at", { mode: "number" }),
		// Who approved which agent. Null only on a grant from before these
		// columns, until its next refresh fills them.
		userId: text("user_id"),
		clientId: text("client_id"),
		clientName: text("client_name"),
		scope: text("scope"),
		lastUsedAt: bigint("last_used_at", { mode: "number" }),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.id] }),
		index("personal_agent_refresh_grants_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		index("personal_agent_refresh_grants_user").on(t.userId),
		foreignKey({
			name: "personal_agent_refresh_grants_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const personalAgentSessions = pgTable(
	"personal_agent_sessions",
	{
		organizationId: text("organization_id").notNull(),
		clientId: text("client_id").notNull(),
		sessionId: text("session_id").notNull(),
		userId: text("user_id").notNull(),
		agentId: text("agent_id"),
		version: text("version").notNull(),
		createdAt: bigint("created_at", { mode: "number" }).notNull(),
		endedAt: bigint("ended_at", { mode: "number" }),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.clientId, t.sessionId, t.userId],
		}),
		foreignKey({
			name: "personal_agent_sessions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
/**
 * A site sign-in a person kept from the cloud browser. `encrypted_state` holds
 * its cookies and local storage; only the tedi runtime opens it, and only for
 * a request from this person.
 */
export const browserSignIns = pgTable(
	"browser_sign_ins",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		/** The person's sign-in subject, as `principal_identities.subject`. */
		userId: text("user_id").notNull(),
		/** One exact host, without a leading `www.`. */
		site: text("site").notNull(),
		encryptedState: text("encrypted_state").notNull(),
		createdAt: text("created_at").notNull(),
		keptAt: text("kept_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		lastUsedAt: text("last_used_at"),
		lastUsedTediId: text("last_used_tedi_id"),
	},
	(t) => [
		uniqueIndex("uq_browser_sign_ins_person_site").on(
			t.organizationId,
			t.userId,
			t.site,
		),
		foreignKey({
			name: "browser_sign_ins_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
/** The tedis a person lets use one kept sign-in. */
export const browserSignInTedis = pgTable(
	"browser_sign_in_tedis",
	{
		signInId: text("sign_in_id").notNull(),
		tediId: text("tedi_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.signInId, t.tediId] }),
		index("idx_browser_sign_in_tedis_tedi").on(t.tediId),
		foreignKey({
			name: "browser_sign_in_tedis_sign_in_id_browser_sign_ins_id_fk",
			columns: [t.signInId],
			foreignColumns: [browserSignIns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "browser_sign_in_tedis_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
