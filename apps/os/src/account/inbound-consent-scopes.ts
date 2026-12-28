import {
	type HumanConsentPreset,
	INFERENCE_CONSENT_SCOPE,
	isInferenceConsentResource,
	selectConsentPreset,
} from "@tedix/mcp-shared/auth/consent-scopes";
import {
	type ConsentPermission,
	normalizeConsentPermissions,
} from "@/shared/consent-permissions";
import { trustedInboundConsentAuthorizationUrl } from "./inbound-consent-urls";
import { asRecord } from "@tedix/api-contract/utils/is-record";

function requestedScopes(context: Record<string, unknown>): unknown {
	const data = asRecord(context.data);
	return data?.inboundAppApproveScopes;
}

/** Missing flow data needs recovery; an explicit empty request is valid. */
export function inboundConsentRequestedPermissions(
	context: Record<string, unknown>,
): ReturnType<typeof normalizeConsentPermissions> | null {
	const requested = requestedScopes(context);
	if (requested === undefined || requested === null) return null;
	// The request is a suggestion. Only the person chooses what to approve.
	return normalizeConsentPermissions(requested).map((scope) => ({
		...scope,
		required: false,
	}));
}

const CONSENT_PROTOCOL_SCOPES = new Set(["openid", "offline_access"]);

/**
 * Descope rejects consent naming any scope the OAuth request did not ask for
 * (E108001), and its consent record already keeps earlier grants for the
 * client. Offer only the requested scopes the resource supports, so a second
 * connection of the same agent never resubmits the first one's additions.
 * A request naming no supported capability (a CLI login whose discovery
 * advertised none) leaves every supported permission to the person.
 */
export function offeredConsentScopeNames(
	supported: readonly string[],
	requested: readonly string[],
): string[] {
	const protocol = requested.filter((name) =>
		CONSENT_PROTOCOL_SCOPES.has(name),
	);
	const asked = supported.filter(
		(name) => requested.includes(name) && !CONSENT_PROTOCOL_SCOPES.has(name),
	);
	return [...new Set([...(asked.length ? asked : supported), ...protocol])];
}

/** The client asked the inference resource for its only permission. */
export function isInferenceConsentRequest(
	supported: readonly string[],
	requested: readonly string[],
): boolean {
	return (
		isInferenceConsentResource(supported) &&
		requested.includes(INFERENCE_CONSENT_SCOPE)
	);
}

/**
 * Tedix stores an approval only with a permission of the resource itself;
 * identifying the account and staying signed in are not enough on their own.
 */
export function canApproveConsentScopes(scopes: readonly string[]): boolean {
	return scopes.some((name) => !CONSENT_PROTOCOL_SCOPES.has(name));
}

/** The access levels a person can approve for this request. */
export function consentPresetOptions(
	offered: readonly { name: string }[],
): HumanConsentPreset[] {
	// A read-only client can offer the same scopes for Read only, Run tasks
	// and All. Show the least powerful accurate label for each distinct set.
	const choices: HumanConsentPreset[] = [];
	const seen = new Set<string>();
	for (const preset of ["minimal", "read", "tasks", "all"] as const) {
		const scopes = selectConsentPreset(offered, preset);
		const key = JSON.stringify(scopes);
		if (!canApproveConsentScopes(scopes) || seen.has(key)) continue;
		seen.add(key);
		choices.push(preset);
	}
	return [...choices, "custom"];
}

/** What starts selected on a first consent. Nothing is granted until approval. */
export function defaultConsentScopeNames(
	offered: readonly { name: string }[],
	supported: readonly string[],
	requested: readonly string[],
): string[] {
	const minimal = selectConsentPreset(offered, "minimal");
	return isInferenceConsentRequest(supported, requested)
		? [INFERENCE_CONSENT_SCOPE, ...minimal]
		: minimal;
}

/** Model requests accept a grant for exactly one organization. */
export function consentOrganizationLimit(supported: readonly string[]): number {
	return isInferenceConsentResource(supported) ? 1 : 10;
}

/** Bulk consent selection follows the displayed order and the organization cap. */
export function firstConsentOrganizationIds(
	organizations: readonly { id: string }[],
): string[] {
	return organizations.slice(0, 10).map((organization) => organization.id);
}

export function defaultConsentOrganizationIds(
	options: { selectedTenantIds: string[]; selectionRevoked?: true },
	eligible: readonly { id: string }[],
	preferredTenant?: string,
	limit = 10,
): string[] {
	if (options.selectionRevoked) return [];
	if (options.selectedTenantIds.length) {
		const kept = options.selectedTenantIds.filter((id) =>
			eligible.some((organization) => organization.id === id),
		);
		// Never pick which of several earlier choices to keep for the person.
		return kept.length <= limit ? kept : [];
	}
	if (preferredTenant)
		return eligible.some(({ id }) => id === preferredTenant)
			? [preferredTenant]
			: [];
	return eligible.length === 1 ? [eligible[0]!.id] : [];
}

/** Platform authority is separate from ordinary permission presets. */
export function selectedConsentPermissions(
	offered: readonly ConsentPermission[],
	selected: readonly string[],
	platformEligible: boolean,
	platformAdministration: boolean,
): ConsentPermission[] {
	return offered.filter((permission) =>
		permission.name === "platform:admin"
			? platformEligible && platformAdministration
			: selected.includes(permission.name),
	);
}

export function consentForm(
	context: Record<string, unknown>,
	scopes: ConsentPermission[],
	selectedTenantIds?: readonly string[],
	consentRevision?: string,
): Record<string, unknown> {
	// ContextKeyInput outputs require their full form.* names in BYOS payloads.
	// Descope merges the current screen's outputs into its flow context. Re-sending
	// inputs from earlier screens can make the consent step reject custom outputs.
	const existing = selectedTenantIds ? {} : (asRecord(context.form) ?? {});
	return {
		...existing,
		thirdPartyAppApproveScopes: scopes.map((scope) => scope.name),
		...(selectedTenantIds
			? { "form.tedixSelectedOrganizations": JSON.stringify(selectedTenantIds) }
			: {}),
		...(consentRevision
			? { "form.tedixConsentRevision": consentRevision }
			: {}),
	};
}

export function inboundConsentClientId(
	authorizationUrl: string | null,
): string | null {
	if (!authorizationUrl) return null;
	const trusted = trustedInboundConsentAuthorizationUrl(authorizationUrl);
	if (!trusted) return null;
	const clientId = new URL(trusted).searchParams.get("client_id")?.trim();
	return clientId && clientId.length <= 2048 ? clientId : null;
}

/** The provider app ID survives the callback when referrer policy hides client_id. */
export function inboundConsentClientReference(
	authorizationUrl: string | null,
	locationUrl: string,
): string | null {
	const clientId = inboundConsentClientId(authorizationUrl);
	if (clientId) return clientId;
	try {
		const appId = new URL(locationUrl).searchParams
			.get("third_party_app_id")
			?.trim();
		return appId && /^TPA[A-Za-z0-9_-]{1,252}$/.test(appId) ? appId : null;
	} catch {
		return null;
	}
}
