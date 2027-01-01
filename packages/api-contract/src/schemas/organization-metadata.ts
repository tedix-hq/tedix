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
import { OrganizationOsThemeSchema } from "./os-theme";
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
import { PortfolioBucketsSchema } from "./organization-portfolio";
import { ProviderOnboardingSchema } from "./provider-onboarding";
import { TediWidgetExperienceSchema } from "./tedi-widget-experience";
import { WorkGmailDraftSettingSchema } from "./work-gmail-draft";

export const OrganizationMetadataSchema = z.object({
	workGmailDraft: WorkGmailDraftSettingSchema.nullable().optional(),
	workProposalTriage: WorkProposalTriageOverrideSchema.optional(),
	agentBrowserChat: AgentBrowserChatGrantSchema.nullable().optional(),
	gatewayVerification: GatewayVerificationGrantSchema.nullable().optional(),
	dispatcherHealth: DispatcherHealthSettingsSchema.optional(),
	personalAgentProtocol: PersonalAgentDiscoveryConfigSchema.optional(),
	sensitiveDataEgressApproval: z
		.boolean()
		.optional()
		.describe(
			"Allow an owner or admin to approve one exact public HTTPS GET for an active sensitive-data-locked run; absent means off. An owner or admin changes this in Tedix OS.",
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
	chatGuestLinks: z
		.boolean()
		.optional()
		.describe(
			"Whether people may share a chat with a guest link; absent means on. The organization owner changes it in Tedix OS; off also stops open links.",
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
			cloudPublish: z
				.boolean()
				.default(false)
				.describe(
					"Lets the cloud publisher check and publish a tedi's saved commit to main. Off by default; set false to stop it at once.",
				),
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
	tediWidget: TediWidgetExperienceSchema.optional().describe(
		"Versioned white-label Tedi widget experience for this provider organization; absent derives neutral defaults from the organization identity.",
	),
});
export type OrganizationMetadata = z.infer<typeof OrganizationMetadataSchema>;
