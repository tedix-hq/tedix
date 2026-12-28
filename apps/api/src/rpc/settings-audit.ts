import {
	SETTINGS_AUDIT_ACTIONS as actions,
	type SettingsAuditAction,
} from "@tedix/api-contract/schemas/audit-actions";
import type { OsAuditFrame, OsAuditRegistry, OsAuditSpec } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

const inputId =
	(key: string) =>
	({ input }: OsAuditFrame) =>
		optionalString(input[key]);
const outputId = ({ output }: OsAuditFrame) => optionalString(output.id);
const userId = ({ context }: OsAuditFrame) =>
	context?.userId ?? context?.user?.sub;
const organizationId = ({ input, context }: OsAuditFrame) =>
	context?.organizationId ?? optionalString(input.organizationId);
// Consent can be changed without an active organization in the browser. Its
// verified MCP resource owns the trail, regardless of the currently selected org.
async function mcpOrganizationId({ input, context }: OsAuditFrame) {
	if (!context) return undefined;
	const { getMcpConsentResource } =
		await import("@tedix/db/queries/mcp-consent/verification");
	const mcpServerId = optionalString(input.mcpServerId);
	const resourceUrl = optionalString(input.resourceUrl);
	const resource = mcpServerId
		? { mcpServerId }
		: resourceUrl
			? { resourceUrl }
			: undefined;
	if (!resource) return undefined;
	return (
		(await getMcpConsentResource(context.db, resource))?.organizationId ??
		undefined
	);
}
function entry(
	action: SettingsAuditAction,
	resourceType: string,
	resourceId: OsAuditSpec["resourceId"],
): OsAuditSpec {
	return { action, resourceType, resourceId, organizationId };
}

// No raw input/output metadata: these handlers carry credentials, consent,
// subscription endpoints and key material. Only stable resource identifiers leave them.
export const ORGANIZATION_PURPOSE_AUDIT: OsAuditRegistry = {
	createRevision: entry(
		actions.purposeCharterRevised,
		"purpose_charter",
		outputId,
	),
};

export const ORGANIZATION_SECRETS_AUDIT: OsAuditRegistry = {
	set: entry(actions.secretSet, "organization_secret", outputId),
	delete: entry(
		actions.secretDeleted,
		"organization_secret",
		inputId("secretId"),
	),
};
function appSecretEntry(
	action: SettingsAuditAction,
	resourceId: OsAuditSpec["resourceId"],
): OsAuditSpec {
	return {
		...entry(action, "app_secret", resourceId),
		metadata: ({ input }) => ({ appId: optionalString(input.appId) }),
	};
}

export const APP_SECRETS_AUDIT: OsAuditRegistry = {
	set: appSecretEntry(actions.appSecretSet, outputId),
	delete: appSecretEntry(actions.appSecretDeleted, (frame) =>
		frame.output.success === true ? inputId("secretId")(frame) : [],
	),
	get: {
		...appSecretEntry(actions.appSecretRevealed, outputId),
		auditOnGet: true,
	},
};

export const ROLE_TEMPLATES_AUDIT: OsAuditRegistry = {
	create: entry(actions.roleCreated, "role_template", outputId),
	copyPlatform: entry(actions.roleCopied, "role_template", outputId),
	update: entry(actions.roleUpdated, "role_template", outputId),
	archive: entry(actions.roleArchived, "role_template", outputId),
	restore: entry(actions.roleRestored, "role_template", outputId),
	apply: entry(actions.roleApplied, "tedi", inputId("tediId")),
};
export const ORGANIZATION_SETTINGS_AUDIT: OsAuditRegistry = {
	configureSso: entry(actions.ssoConfigured, "organization", organizationId),
	generateSsoSetupLink: entry(
		actions.ssoSetupLinkCreated,
		"organization",
		organizationId,
	),
	createApiKey: {
		...entry(actions.apiKeyCreated, "api_key", ({ output }) =>
			optionalString((output.apiKey as { id?: unknown } | undefined)?.id),
		),
		organizationId: inputId("organizationId"),
	},
	revokeApiKey: {
		...entry(actions.apiKeyRevoked, "api_key", inputId("keyId")),
		organizationId: inputId("organizationId"),
	},
	deleteApiKey: {
		...entry(actions.apiKeyDeleted, "api_key", inputId("keyId")),
		organizationId: inputId("organizationId"),
	},
	rotateApiKey: {
		...entry(actions.apiKeyRotated, "api_key", inputId("keyId")),
		organizationId: inputId("organizationId"),
	},
	beginCustomDomain: entry(
		actions.domainBegun,
		"organization_domain",
		({ output }) => optionalString(output.claimId),
	),
	verifyCustomDomain: entry(
		actions.domainVerified,
		"organization_domain",
		inputId("claimId"),
	),
	removeCustomDomain: entry(
		actions.domainRemoved,
		"organization_domain",
		inputId("claimId"),
	),
	setDataResidency: {
		...entry(actions.residencySet, "organization", organizationId),
		metadata: ({ output }) => ({
			mode: output.mode,
			revision: output.revision,
		}),
	},
	publishResidencyProviderVersion: entry(
		actions.providerPublished,
		"residency_provider",
		inputId("memberKey"),
	),
	disableMcpAuthorization: {
		...entry(actions.mcpDisabled, "mcp_authorization", inputId("mcpServerId")),
		organizationId: mcpOrganizationId,
	},
	stageMultiOrgMcpConsent: {
		...entry(actions.mcpStaged, "mcp_consent", userId),
		organizationId: mcpOrganizationId,
	},
	revokeMultiOrgMcpConsent: {
		...entry(actions.mcpRevoked, "mcp_consent", userId),
		organizationId: mcpOrganizationId,
	},
	revokeMcpSignIn: {
		...entry(actions.mcpRevoked, "mcp_consent", inputId("revision")),
		organizationId: mcpOrganizationId,
	},
	revokeOrganizationMcpSignIn: {
		...entry(actions.mcpRevoked, "mcp_consent", inputId("revision")),
	},
	revokeMcpInstallation: {
		...entry(actions.mcpRevoked, "mcp_installation", ({ output }) =>
			optionalString(output.consentRevision ?? output.accessTokenDigest),
		),
		organizationId: mcpOrganizationId,
	},
};
export const WEB_PUSH_AUDIT: OsAuditRegistry = {
	subscribe: {
		...entry(actions.pushSubscribed, "web_push", userId),
		resourceId: (frame) =>
			frame.output.enabled === false ? [] : userId(frame),
	},
	unsubscribe: entry(actions.pushUnsubscribed, "web_push", userId),
	setPreferences: entry(actions.pushPreferencesSet, "web_push", userId),
	setVisibility: entry(actions.pushVisibilitySet, "web_push", userId),
};

export const SETTINGS_AUDIT_NON_EMITTING: Readonly<Record<string, string>> = {
	"webPush.sendTest":
		"Sends one fixed test notification to the caller's own devices; no setting changes.",
	"organizations.verifyMultiOrgMcpGrant":
		"Internal grant verification and lazy activation; human consent changes are audited at stage and revoke.",
};
export const PERSONAL_RESOURCE_DELEGATIONS_AUDIT: OsAuditRegistry = {
	create: entry(
		actions.personalResourceDelegationCreated,
		"personal_resource_delegation",
		outputId,
	),
	revoke: entry(
		actions.personalResourceDelegationRevoked,
		"personal_resource_delegation",
		outputId,
	),
};
export const BROWSER_SIGN_INS_AUDIT: OsAuditRegistry = {
	stopTedi: {
		...entry(
			actions.browserSignInTediStopped,
			"browser_sign_in",
			inputId("id"),
		),
		metadata: ({ input }) => ({ tediId: optionalString(input.tediId) }),
	},
	remove: entry(actions.browserSignInRemoved, "browser_sign_in", inputId("id")),
};
export const ROUTING_MODE_AUDIT: OsAuditRegistry = {
	setProfile: entry(
		actions.routingProfileSet,
		"routing_profile",
		(frame) => inputId("scopeId")(frame) ?? organizationId(frame),
	),
	set: entry(
		actions.routingModeSet,
		"routing_mode",
		(frame) => inputId("scopeId")(frame) ?? organizationId(frame),
	),
};
