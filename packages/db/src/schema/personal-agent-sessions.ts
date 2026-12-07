import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

/** Pseudonymous protocol continuity only; never account authorization or JWTs. */
export const personalAgentSessions = sqliteTable(
	"personal_agent_sessions",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		clientId: text("client_id").notNull(),
		sessionId: text("session_id").notNull(),
		userId: text("user_id").notNull(),
		agentId: text("agent_id"),
		version: text("version").notNull(),
		createdAt: integer("created_at").notNull(),
		endedAt: integer("ended_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.clientId, t.sessionId, t.userId],
		}),
	],
);

/** One fixed-window counter per client and organization, not per sid. */
export const personalAgentClientRates = sqliteTable(
	"personal_agent_client_rates",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		clientId: text("client_id").notNull(),
		windowStart: integer("window_start").notNull(),
		requests: integer("requests").notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.clientId] })],
);

/** Expiring, atomic replay claims for OAuth assertions and authorization codes. */
export const personalAgentOAuthClaims = sqliteTable(
	"personal_agent_oauth_claims",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		digest: text("digest").notNull(),
		expiresAt: integer("expires_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.digest] }),
		index("personal_agent_oauth_claims_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
	],
);

export const personalAgentRefreshGrants = sqliteTable(
	"personal_agent_refresh_grants",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		id: text("id").notNull(),
		generation: integer("generation").notNull().default(0),
		expiresAt: integer("expires_at").notNull(),
		revokedAt: integer("revoked_at"),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.id] }),
		index("personal_agent_refresh_grants_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
	],
);

export const personalAgentDeviceGrants = sqliteTable(
	"personal_agent_device_grants",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		deviceDigest: text("device_digest").notNull(),
		userDigest: text("user_digest").notNull(),
		clientId: text("client_id").notNull(),
		consent: text("consent").notNull(),
		expiresAt: integer("expires_at").notNull(),
		nextPollAt: integer("next_poll_at").notNull(),
		pollInterval: integer("poll_interval").notNull(),
		decidedAt: integer("decided_at"),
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
	],
);
