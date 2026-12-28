/**
 * Organizations Schema
 * Canonical tenant entities with external identity-provider mappings.
 *
 * Organizations are the top-level billing/team entity that own multiple AI apps (brands).
 * Descope-specific columns support the certified adapter; principal mappings
 * own the provider-neutral authentication join.
 */

import type {
	ConnectionAllowedResources,
	ConnectionConsumerGrants,
} from "@tedix/api-contract/schemas/connection-credentials";
import { sql } from "drizzle-orm";
import type { DecisionLearningConfig } from "@tedix/api-contract/schemas/decision-learning";
import type { OutboundPolicy } from "@tedix/api-contract/schemas/outbound";
import type { McpNetworkControlConfig } from "@tedix/api-contract/schemas/mcp-network-security";
import type { OrganizationOsTheme } from "@tedix/api-contract/schemas/os-theme";
import type {
	ApprovalMode,
	ReadOnlyCommandPattern,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import type { OrganizationMetadata as OrganizationContractMetadata } from "@tedix/api-contract/schemas/organization-metadata";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

// ============================================================================
// Organizations Table
// ============================================================================

export const organizations = sqliteTable(
	"organizations",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull().unique(),

		// Organization type: "personal" for auto-created user workspaces, "organization" for team orgs
		type: text("type").notNull().default("organization"), // "personal" | "organization"

		// Certified Descope adapter subject. Canonical auth uses
		// principal_identities(provider, issuer, subject).
		descopeTenantId: text("descope_tenant_id").unique(),

		// Branding
		logoUrl: text("logo_url"),
		description: text("description"),

		// Usage tracking
		appsCount: integer("apps_count").default(0),

		// Feature flags (JSON)
		// Controls what features are available for this organization
		features: text("features", { mode: "json" }).$type<OrganizationFeatures>(),

		// General metadata (JSON)
		metadata: text("metadata", { mode: "json" }).$type<OrganizationMetadata>(),

		// Timestamps
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("organizations_slug_unique").on(table.slug),
		uniqueIndex("organizations_descope_tenant_id_unique")
			.on(table.descopeTenantId)
			.where(sql`${table.descopeTenantId} IS NOT NULL`),
		index("idx_org_slug").on(table.slug),
		index("idx_org_descope").on(table.descopeTenantId),
		index("organizations_type_idx").on(table.type),
	],
);

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * Organization feature flags
 * Controls what features are available based on subscription tier
 */
export interface OrganizationFeatures {
	/** Maximum number of AI apps this org can create */
	maxApps?: number;
	/** Maximum CMS sites; paused sites still occupy a slot. */
	maxCmsSites?: number;
	/** Maximum team members */
	maxTeamMembers?: number;
	/** Custom domain support for MCP endpoints */
	customDomain?: boolean;
	/** SSO/SAML support via Descope */
	sso?: boolean;
	/** API access for programmatic management */
	apiAccess?: boolean;
	/** Priority support channel */
	prioritySupport?: boolean;
	/** Advanced analytics */
	advancedAnalytics?: boolean;
	/** White-label (remove Tedix branding) */
	whiteLabel?: boolean;
	/** Tedix OS provisioned: `{slug}.os.tedix.dev` resolves to the OS shell */
	os: boolean;
}

/**
 * Organization metadata
 * Additional organization information
 */
export interface OrganizationMetadata {
	workProposalTriage?: OrganizationContractMetadata["workProposalTriage"];
	agentBrowserChat?: OrganizationContractMetadata["agentBrowserChat"];
	gatewayVerification?: OrganizationContractMetadata["gatewayVerification"];
	cancelledAt?: OrganizationContractMetadata["cancelledAt"];
	retiredAt?: OrganizationContractMetadata["retiredAt"];
	retiredSlug?: OrganizationContractMetadata["retiredSlug"];
	memoryRetained?: OrganizationContractMetadata["memoryRetained"];

	personalAgentProtocol?: OrganizationContractMetadata["personalAgentProtocol"];
	workGmailDraft?: OrganizationContractMetadata["workGmailDraft"];
	sensitiveDataEgressApproval?: boolean;
	/** Public-egress argument scanning policy; absent defaults to block. */
	secretEgressMode?: "block" | "warn";
	/** Personal-data masking on sensitive_data tool results; absent means off. */
	personalDataRedaction?: { enabled: boolean };
	chatGuestLinks?: boolean;
	agentRequestApprovals?: OrganizationContractMetadata["agentRequestApprovals"];
	sessionProjectBindings?: OrganizationContractMetadata["sessionProjectBindings"];
	modelFallback?: OrganizationContractMetadata["modelFallback"];
	chatModels?: OrganizationContractMetadata["chatModels"];
	workStewardship?: OrganizationContractMetadata["workStewardship"];
	workDelegation?: OrganizationContractMetadata["workDelegation"];
	delegatedApprovals?: OrganizationContractMetadata["delegatedApprovals"];
	decisionLearning?: DecisionLearningConfig;
	connectionConsumerGrants?: Record<string, ConnectionConsumerGrants>;
	connectionResourceLimits?: Record<string, ConnectionAllowedResources | null>;
	/** Providers whose shared account was connected when last seen. */
	sharedConnections?: string[];
	/** Shared accounts whose last check found a permission missing. */
	limitedConnections?: Record<string, true>;
	/** Shared accounts their provider no longer accepts. */
	refusedConnections?: Record<string, { since: string; told?: true }>;
	portfolioBuckets?: OrganizationContractMetadata["portfolioBuckets"];
	identityProvider?: import("@tedix/api-contract/schemas/oidc-identity").OidcIdentityConfig;
	providerCustomerKey?: string;
	providerOnboarding?: OrganizationContractMetadata["providerOnboarding"];
	tediWidget?: OrganizationContractMetadata["tediWidget"];
	/** Published, validated Tedix OS semantic appearance inputs. */
	osTheme?: OrganizationOsTheme | null;
	outboundReview?: OutboundPolicy;
	/** Organization health alarm and runner freshness thresholds. */
	dispatcherHealth?: OrganizationContractMetadata["dispatcherHealth"];
	/** Optional Cloudflare One network overlay; never a Tedix authorization source. */
	mcpNetworkControl?: McpNetworkControlConfig;
	/** Gateway web search for tedis; absent means off. */
	webSearch?: OrganizationContractMetadata["webSearch"];
	/** Org admin overrides of "check each person's access" per organization account. */
	connectionAccessChecks?: OrganizationContractMetadata["connectionAccessChecks"];
	/** The organization's own publishing channel named by owned-channel receipts. */
	ownedChannel?: OrganizationContractMetadata["ownedChannel"];
	/** Inbound human OAuth client admission; absent admits every verified client. */
	mcpInboundClientPolicy?: OrganizationContractMetadata["mcpInboundClientPolicy"];
	/** Organization-wide browser boundary; per-tedi policy may narrow it further. */
	browserEgress?: {
		allowedHostnames?: string[];
		deniedHostnames?: string[];
	};
	/**
	 * Command lines a person's own computer runs without asking in their
	 * private workspace chat; absent uses the platform's list, [] allows none.
	 */
	readOnlyCommands?: ReadOnlyCommandPattern[] | null;
	/**
	 * Work start mode (absent defaults to auto), also the workspace chat default.
	 * The workspace's highest mode caps chat.
	 */
	defaultApprovalMode?: ApprovalMode | null;
	/** Industry vertical (for analytics/recommendations) */
	industryVertical?: string;
	/** Primary country */
	country?: string;
	/** Timezone for reports */
	timezone?: string;
	/** Company website */
	website?: string;
	/** Primary contact email */
	contactEmail?: string;
	/** How they found Tedix */
	referralSource?: string;
	/** Notes from onboarding */
	onboardingNotes?: string;
}

// ============================================================================
// Inferred Types
// ============================================================================

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;

// ============================================================================
// Enum Types
// ============================================================================

export type OrganizationType = "personal" | "organization";
export const ORGANIZATION_TYPE_VALUES = ["personal", "organization"] as const;

export type OrganizationFeaturePlanKey =
	| "starter"
	| "growth"
	| "business"
	| "solo"
	| "startup"
	| "agency"
	| "enterprise"
	| "group";
// ============================================================================
// Default Organization Features by Billing Plan
// ============================================================================

/**
 * Default organization feature limits by canonical billing plan.
 */
export const DEFAULT_ORGANIZATION_FEATURES_BY_PLAN: Record<
	OrganizationFeaturePlanKey,
	Omit<OrganizationFeatures, "os">
> = {
	starter: {
		maxApps: 1,
		maxCmsSites: 1,
		maxTeamMembers: 2,
		customDomain: false,
		sso: false,
		apiAccess: false,
		prioritySupport: false,
		advancedAnalytics: false,
		whiteLabel: false,
	},
	growth: {
		maxApps: 5,
		maxCmsSites: 5,
		maxTeamMembers: 5,
		customDomain: false,
		sso: false,
		apiAccess: true,
		prioritySupport: false,
		advancedAnalytics: true,
		whiteLabel: false,
	},
	business: {
		maxApps: 15,
		maxCmsSites: 15,
		maxTeamMembers: 15,
		customDomain: true,
		sso: false,
		apiAccess: true,
		prioritySupport: false,
		advancedAnalytics: true,
		whiteLabel: false,
	},
	// Organization-fee plans charge per builder seat; approvers and viewers
	// are free, so member limits stay generous.
	solo: {
		maxApps: 3,
		maxCmsSites: 1,
		maxTeamMembers: 5,
		customDomain: false,
		sso: false,
		apiAccess: true,
		prioritySupport: false,
		advancedAnalytics: false,
		whiteLabel: false,
	},
	startup: {
		maxApps: 15,
		maxCmsSites: 5,
		maxTeamMembers: 50,
		customDomain: true,
		sso: false,
		apiAccess: true,
		prioritySupport: false,
		advancedAnalytics: true,
		whiteLabel: false,
	},
	agency: {
		maxApps: 50,
		maxCmsSites: 25,
		maxTeamMembers: 200,
		customDomain: true,
		sso: false,
		apiAccess: true,
		prioritySupport: false,
		advancedAnalytics: true,
		whiteLabel: true,
	},
	group: {
		maxApps: 200,
		maxCmsSites: 100,
		maxTeamMembers: 1000,
		customDomain: true,
		sso: true,
		apiAccess: true,
		prioritySupport: true,
		advancedAnalytics: true,
		whiteLabel: true,
	},
	enterprise: {
		maxApps: 50,
		maxCmsSites: 25,
		maxTeamMembers: 50,
		customDomain: true,
		sso: true,
		apiAccess: true,
		prioritySupport: true,
		advancedAnalytics: true,
		whiteLabel: true,
	},
};
