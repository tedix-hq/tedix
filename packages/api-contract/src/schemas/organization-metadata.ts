import { OrganizationChatModelPreferencesSchema } from "./model-catalog-preferences";
import * as z from "zod";
import { WorkProposalTriageOverrideSchema } from "./work-proposal-triage";
import { AgentBrowserChatGrantSchema } from "./agent-browser-chat";
import {
	DispatcherHealthSettingsSchema,
	GatewayVerificationGrantSchema,
} from "./dispatcher-health";
import { DelegatedApprovalsPolicySchema } from "./delegated-approvals";
import { WorkDelegationSettingsSchema } from "./lane-execution";
import { ModelFallbackPolicySchema } from "./model-fallback";
import { DecisionLearningConfigSchema } from "./decision-learning";
import { WorkStewardshipPolicySchema } from "./work-stewardship";
import { JevSettingsSchema } from "./jev";
import {
	EmbeddedTediSelectionPolicySchema,
	EmbeddedTurnQuotaPolicySchema,
} from "./embedded-widget-access";
import { OrganizationOsThemeSchema } from "./os-theme";
import { PortableWebMcpProfileSchema } from "./portable-webmcp";
import { WebSearchPolicySchema } from "./web-search";
import { McpInboundClientPolicySchema } from "./mcp-grant";
import {
	OwnedChannelCollectionSchema,
	OwnedChannelNameSchema,
	OwnedChannelPublisherTediIdSchema,
} from "./mcp-governance";
import {
	ApprovalModeSchema,
	ReadOnlyCommandListSchema,
} from "./workspace-agent-access";
import { PersonalAgentDiscoveryConfigSchema } from "./organization-discovery";

// =============================================================================
// NESTED SCHEMAS
// =============================================================================

/**
 * SSO Setup Suite (S4) configuration — mirrors @descope/node-sdk
 * `SSOSetupSuiteSettings` (added in 2.5.0).
 *
 * Fields control which pieces of the self-service S4 portal are exposed
 * to the customer's IT admin when they configure their IdP.
 */
export const SsoSetupDisabledFeaturesSchema = z.object({
	saml: z.boolean().optional(),
	oidc: z.boolean().optional(),
	scim: z.boolean().optional(),
	ssoDomains: z.boolean().optional(),
	groupMapping: z.boolean().optional(),
});
export type SsoSetupDisabledFeatures = z.infer<
	typeof SsoSetupDisabledFeaturesSchema
>;

export const SsoSetupSuiteSettingsSchema = z.object({
	enabled: z.boolean().optional(),
	styleId: z.string().optional(),
	disabledFeatures: SsoSetupDisabledFeaturesSchema.optional(),
});
export type SsoSetupSuiteSettings = z.infer<typeof SsoSetupSuiteSettingsSchema>;

/**
 * SSO status surfaced to the OS admin UI. `enabled` reflects whether S4 is
 * turned on for the tenant; `authType` is the connection type the
 * customer has actually wired up via the S4 portal (or null if no IdP yet).
 */
export const SsoStatusSchema = z.object({
	enabled: z.boolean(),
	authType: z.enum(["none", "saml", "oidc"]).nullable(),
	disabledFeatures: SsoSetupDisabledFeaturesSchema.nullable(),
	styleId: z.string().nullable(),
});
export type SsoStatus = z.infer<typeof SsoStatusSchema>;

/**
 * Organization features schema
 */
export const OrganizationFeaturesSchema = z.object({
	maxApps: z.number().optional(),
	maxCmsSites: z.number().int().min(0).optional(),
	maxTeamMembers: z.number().optional(),
	customDomain: z.boolean().optional(),
	sso: z.boolean().optional(),
	apiAccess: z.boolean().optional(),
	prioritySupport: z.boolean().optional(),
	advancedAnalytics: z.boolean().optional(),
	whiteLabel: z.boolean().optional(),
	os: z
		.boolean()
		.optional()
		.describe(
			"Whether the organization is provisioned on its canonical {slug}.os.tedix.dev origin.",
		),
});
export type OrganizationFeatures = z.infer<typeof OrganizationFeaturesSchema>;

/**
 * Organization metadata schema
 */
export const ProviderOnboardingSchema = z.object({
	enabled: z.boolean(),
	providerAppId: z.uuid(),
	providerApiKeyId: z.uuid(),
	allowedOrigin: z
		.url()
		.refine((value) => URL.canParse(value) && new URL(value).origin === value, {
			message: "Use an origin without a path",
		}),
	hostTenantArgument: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
	hostTenantNamespace: z.string().regex(/^[a-z][a-z0-9_]{1,127}$/),
	ownerUserId: z.string().min(1),
	ownerEmail: z.email(),
	billingPlanKey: z.enum(["growth", "business", "enterprise"]),
	language: z
		.string()
		.min(2)
		.max(10)
		.optional()
		.describe("Omit to use the standard worker language."),
	timezone: z
		.string()
		.max(100)
		.optional()
		.describe("Omit to use the standard worker timezone."),
	personality: z
		.string()
		.max(10000)
		.optional()
		.describe("Omit to use the standard worker instructions."),
});

export const PortfolioBucketSchema = z.object({
	key: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.regex(/^[a-z0-9][a-z0-9_-]*$/),
	label: z.string().trim().min(1).max(100),
	description: z.string().trim().max(500).optional(),
});
export type PortfolioBucket = z.infer<typeof PortfolioBucketSchema>;
export const PortfolioBucketsSchema = z
	.array(PortfolioBucketSchema)
	.max(50)
	.refine(
		(buckets) =>
			new Set(buckets.map((bucket) => bucket.key)).size === buckets.length,
		"Each section needs a unique key",
	);

export const OrganizationMetadataSchema = z.object({
	workProposalTriage: WorkProposalTriageOverrideSchema.optional(),
	agentBrowserChat: AgentBrowserChatGrantSchema.nullable().optional(),
	gatewayVerification: GatewayVerificationGrantSchema.nullable().optional(),
	dispatcherHealth: DispatcherHealthSettingsSchema.optional(),
	personalAgentProtocol: PersonalAgentDiscoveryConfigSchema.optional(),
	sensitiveDataEgressApproval: z
		.boolean()
		.optional()
		.describe(
			"Allow an owner or admin to approve one exact public HTTPS GET for an active sensitive-data-locked run; absent means off.",
		),
	secretEgressMode: z
		.enum(["block", "warn"])
		.optional()
		.describe(
			"How the MCP gateway handles detected secrets in public-egress tool arguments; absent defaults to block.",
		),
	personalDataRedaction: z
		.strictObject({ enabled: z.boolean() })
		.optional()
		.describe(
			"When enabled, the MCP gateway masks email addresses, phone numbers and national identifiers in results of tools declared sensitive_data; absent means off.",
		),
	agentRequestApprovals: z
		.strictObject({ approver: z.literal("org_admin") })
		.nullable()
		.optional()
		.describe(
			"Enable agent requests after the organization owner chooses org-admin approval; absent means disabled.",
		),
	sessionProjectBindings: z
		.array(
			z.strictObject({
				prefix: z.string().trim().min(1).max(120),
				projectId: z.uuid(),
			}),
		)
		.max(100)
		.optional()
		.describe(
			"Case-insensitive session-name prefixes mapped to projects. Longest prefix wins; linked Work takes precedence.",
		),
	modelFallback: ModelFallbackPolicySchema.nullable().optional(),
	chatModels: OrganizationChatModelPreferencesSchema.nullable().optional(),
	workDelegation: WorkDelegationSettingsSchema.optional(),
	delegatedApprovals: DelegatedApprovalsPolicySchema.optional().describe(
		"Only the human organization owner can enable delegation or designate lead agents; absent means off.",
	),
	workStewardship: WorkStewardshipPolicySchema.optional().describe(
		"Creation-time stewardship defaults; explicit ownership and human execution are preserved.",
	),
	decisionLearning: DecisionLearningConfigSchema.optional(),
	portfolioBuckets: PortfolioBucketsSchema.optional(),
	githubWorkstationCredentials: z
		.object({
			enabled: z.boolean(),
			allowedInstallationIds: z
				.array(z.number().int().positive().safe())
				.max(100)
				.default([])
				.describe(
					"GitHub App installations the operator has verified as this organization's own. A tedi's repository settings cannot name any other.",
				),
			disabledInstallationIds: z
				.array(z.number().int().positive().safe())
				.max(100)
				.default([]),
			disabledRepositoryIds: z
				.array(z.number().int().positive().safe())
				.max(500)
				.default([]),
		})
		.optional()
		.describe(
			"Operator-owned workstation GitHub App authority: the organization switch, its verified installations, and installation and repository kill controls. Only platform authority can change it.",
		),
	webSearch: WebSearchPolicySchema.optional().describe(
		"Public web search for tedis through the configured provider; off unless enabled.",
	),
	defaultApprovalMode: ApprovalModeSchema.nullable()
		.optional()
		.describe(
			"Approval mode for Work starts and the default in workspace chat. Work defaults to auto; stricter modes retain separate approval and purpose checks. Each workspace's highest mode still caps chat.",
		),
	readOnlyCommands: ReadOnlyCommandListSchema.nullable()
		.optional()
		.describe(
			"Command lines a person's own computer runs without asking in their private workspace chat; null or absent uses the platform's list, [] allows none.",
		),
	connectionAccessChecks: z
		.array(
			z.strictObject({
				connectionInstanceId: z.uuid(),
				checkEachPersonsAccess: z.boolean(),
			}),
		)
		.max(200)
		.optional()
		.describe(
			"Org admin overrides of 'check each person's access' per organization account; accounts without an entry use the provider default.",
		),
	ownedChannel: z
		.strictObject({
			channel: OwnedChannelNameSchema,
			publisherTediId: OwnedChannelPublisherTediIdSchema.optional().describe(
				"Id of the one active tedi allowed to publish under a receipt; absent means no publish is approved.",
			),
			collection: OwnedChannelCollectionSchema.optional().describe(
				"The content collection receipts cover, such as posts; absent means none can be issued or used.",
			),
			locales: z
				.array(z.string().trim().min(1).max(35))
				.max(50)
				.optional()
				.describe(
					"Locales a publish call may name; a call without a locale is always allowed, absent allows none.",
				),
		})
		.nullable()
		.optional()
		.describe(
			"The organization's own publishing channel, such as its blog address, and who may publish to it. Owned-channel publish authorizations name it and are honored only while it matches; absent means none can be issued.",
		),
	mcpInboundClientPolicy: McpInboundClientPolicySchema.optional().describe(
		"Which OAuth clients members may connect to this organization's MCP servers. Absent admits every verified client; audit records allowlist misses; enforce admits listed clients only.",
	),
	jev: JevSettingsSchema.optional().describe(
		"Bounded Jev ranking defaults enabled; explicit tenant and purpose denials remain authoritative.",
	),
	providerOnboarding: ProviderOnboardingSchema.optional().describe(
		"Platform-owned defaults authorizing provider customer activation.",
	),
	providerCustomerKey: z
		.string()
		.regex(/^[a-f0-9]{32}$/)
		.optional()
		.describe("Platform-owned automatic customer provisioning identity."),
	cancelledAt: z
		.string()
		.optional()
		.describe("Absent until phase-one organization cancellation is recorded."),
	cancelReason: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Optional operator rationale; null records an explicit cancellation without a supplied reason.",
		),
	retiredAt: z
		.string()
		.optional()
		.describe(
			"Absent for live organizations; set when external access is retired without deleting customer memory.",
		),
	retiredSlug: z
		.string()
		.optional()
		.describe(
			"Canonical tenant slug preserved when retirement renames the live row.",
		),
	memoryRetained: z
		.boolean()
		.optional()
		.describe(
			"Retirement receipt confirming the organization and tedi memory rows were retained.",
		),
	industryVertical: z.string().optional(),
	country: z.string().optional(),
	timezone: z.string().optional(),
	website: z.string().optional(),
	contactEmail: z.email().optional(),
	referralSource: z.string().optional(),
	onboardingNotes: z.string().optional(),
	osTheme: OrganizationOsThemeSchema.nullable()
		.optional()
		.describe(
			"Absent for organizations that never configured OS appearance; null explicitly resets the published profile to the Tedix default",
		),
	tediWidget: z
		.object({
			tediSelection: EmbeddedTediSelectionPolicySchema.optional().describe(
				"Absent until an administrator configures OS quick chat workers; no name-based routing fallback is applied.",
			),
			defaultModelRef: z
				.string()
				.min(1)
				.max(200)
				.optional()
				.describe(
					"Canonical `provider/model-id` the OS quick chat routes at when the user picks nothing. Absent means inherit the tedi's own resolved chat model. Advisory: the session mint drops a ref the model catalog denies for that tedi, so this can never widen what a session may spend.",
				),
			version: z.literal(1),
			turnQuota: EmbeddedTurnQuotaPolicySchema.optional().describe(
				"Per-visitor and per-origin embedded turn ceilings per hour. Absent fields use the runtime platform defaults.",
			),
			analyticsEnabled: z
				.boolean()
				.optional()
				.describe(
					"Explicit provider consent to send content-free widget lifecycle and reliability events; absence is disabled.",
				),
			locale: z
				.string()
				.regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
				.optional()
				.describe(
					"Optional for configurations published before locale support; absence resolves to the neutral English provider default.",
				),
			title: z.string().trim().min(1).max(80),
			subtitle: z.string().trim().min(1).max(160),
			product: z.string().trim().min(1).max(100),
			assistantLogoUrl: z
				.url()
				.optional()
				.describe("Optional assistant logo override."),
			assistantLogoUrlDark: z
				.url()
				.optional()
				.describe("Optional dark-theme assistant logo override."),
			launcherIconUrl: z
				.url()
				.optional()
				.describe("Optional launcher icon override."),
			launcherIconUrlDark: z
				.url()
				.optional()
				.describe("Optional dark-theme launcher icon override."),
			accentColor: z
				.string()
				.regex(/^#[0-9a-fA-F]{6}$/)
				.optional()
				.describe(
					"Optional light-theme accent; absence uses the provider default.",
				),
			accentColorDark: z
				.string()
				.regex(/^#[0-9a-fA-F]{6}$/)
				.optional()
				.describe("Optional dark-theme accent; absence uses the light accent."),
			themeMode: z
				.enum(["host", "system", "light", "dark"])
				.optional()
				.describe(
					"Optional theme authority; absence preserves the host-driven default.",
				),
			launcherPosition: z
				.enum(["bottom-left", "bottom-right"])
				.optional()
				.describe(
					"Optional launcher edge; absence preserves bottom-right placement.",
				),
			horizontalOffset: z
				.number()
				.int()
				.min(8)
				.max(120)
				.optional()
				.describe("Optional horizontal launcher offset in pixels."),
			bottomOffset: z
				.number()
				.int()
				.min(8)
				.max(120)
				.optional()
				.describe("Optional bottom launcher offset in pixels."),
			zIndex: z
				.number()
				.int()
				.min(1)
				.max(2147483647)
				.optional()
				.describe("Optional widget stacking order."),
			launcherMode: z
				.enum(["default", "hidden", "host"])
				.optional()
				.describe(
					"Optional launcher ownership mode; host delegates opening to the embedding page.",
				),
			startMode: z
				.enum(["home", "conversation"])
				.optional()
				.describe(
					"Optional initial surface; conversation bypasses the widget home.",
				),
			homeModules: z
				.array(z.enum(["welcome", "attention", "recent"]))
				.max(3)
				.optional()
				.describe(
					"Optional ordered widget-home modules; absence preserves the standard home.",
				),
			translations: z
				.record(
					z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/),
					z
						.object({
							title: z
								.string()
								.trim()
								.min(1)
								.max(80)
								.optional()
								.describe("Optional localized assistant title."),
							subtitle: z
								.string()
								.trim()
								.min(1)
								.max(160)
								.optional()
								.describe("Optional localized assistant subtitle."),
							welcomeHeading: z
								.string()
								.trim()
								.min(1)
								.max(160)
								.optional()
								.describe("Optional localized home heading."),
							welcomeBody: z
								.string()
								.trim()
								.min(1)
								.max(320)
								.optional()
								.describe("Optional localized home description."),
							conversationStarters: z
								.array(z.string().trim().min(1).max(240))
								.max(6)
								.optional()
								.describe("Optional localized conversation starters."),
						})
						.catchall(
							z
								.string()
								.trim()
								.min(1)
								.max(400)
								.describe(
									"Optional override for one widget copy key in this locale.",
								),
						),
				)
				.optional()
				.describe(
					"Optional locale-keyed copy overrides with exact-then-base fallback.",
				),
			conversationStarters: z.array(z.string().trim().min(1).max(240)).max(6),
			webMcpProfile: PortableWebMcpProfileSchema.optional().describe(
				"Organization-managed portable route tools projected by signed embedded widget sessions; execution authority remains host- or installation-bound.",
			),
		})
		.optional()
		.describe(
			"Versioned white-label Tedi widget experience for this provider organization; absent derives neutral defaults from the organization identity.",
		),
});
export type OrganizationMetadata = z.infer<typeof OrganizationMetadataSchema>;
