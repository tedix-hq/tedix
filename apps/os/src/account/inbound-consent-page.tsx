import { Info } from "@phosphor-icons/react";
import { LoadingArea } from "@/components/loading-area";
import { Loader } from "@/components/kumo/loader";
import {
	type HumanConsentPreset,
	selectConsentPreset,
} from "@tedix/mcp-shared/auth/consent-scopes";
import {
	Descope,
	useDescope,
	useSession,
	useUser,
} from "@descope/react-sdk/flows";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TedixDescopeProvider } from "@/shared/descope-provider";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Surface } from "@/components/kumo/surface";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { useDocumentTitle } from "@/lib/use-document-title";
import { createInboundConsentApi } from "@/lib/api";
import { TedixBrandLogo } from "@/shared/tedix-brand";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import { ConsentPermissionGroups } from "@/account/consent-permission-groups";
import { InboundConsentPasswordSignIn } from "@/account/inbound-consent-password-sign-in";
import {
	CONSENT_STEPS,
	ConsentOrganizationChips,
	ConsentPresets,
	ConsentProgress,
	ConsentReviewPermissions,
	ConsentSelectionSummary,
	PlatformAdministrationWarning,
	type ConsentStep,
} from "@/account/consent-controls";
import {
	isTedixByosLoginScreen,
	TedixByosLoginScreen,
} from "@/account/descope-byos-login-screen";
import {
	DESCOPE_LOGIN_INTERACTIONS,
	DESCOPE_OTP_SCREEN_NAME,
	resolveDescopePasswordScreen,
	type DescopeByosContext,
	type DescopeFlowNext,
} from "@/shared/descope-byos-contract";
import { TedixByosOtpScreen } from "@/shared/descope-byos-otp-screen";
import {
	TedixByosPasswordScreen,
	type ByosPasswordScreenContract,
} from "@/shared/descope-byos-password-screen";
import {
	type ConsentPermission,
	normalizeConsentPermissions,
} from "@/shared/consent-permissions";

export const INBOUND_CONSENT_FLOW_ID = "inbound-apps-multi-org-consent";
export const INBOUND_CONSENT_SCREEN_NAMES = new Set([
	"Consent Screen - Verified App",
	"Consent Screen - Unverified App",
	"Consent Screen - Verified",
	"Consent Screen - Unverified",
]);
export const INBOUND_CONSENT_AUTHORIZE_INTERACTION = "_Z6xPaS9jy";
export const INBOUND_CONSENT_CANCEL_INTERACTION = "6N3cb_5t3T";
export const INBOUND_CONSENT_RECOVERY_STORAGE_PREFIX =
	"tedix-inbound-consent-authorization:";

type InboundConsentFlowFailure =
	| "expired-callback"
	| "invalid-session"
	| "lost-request"
	| "unknown";

type ConsentRecoveryStorage = Pick<Storage, "getItem" | "setItem">;

type ConsentScreenState = {
	kind: "consent";
	context: Record<string, unknown>;
	next: DescopeFlowNext;
	scopes: ConsentPermission[];
};

type LoginScreenState = {
	kind: "login";
	context: DescopeByosContext;
	next: DescopeFlowNext;
};

type OtpScreenState = {
	kind: "otp";
	context: DescopeByosContext;
	next: DescopeFlowNext;
};

type InboundCustomScreenState =
	| ConsentScreenState
	| LoginScreenState
	| OtpScreenState
	| {
			kind: "password";
			contract: ByosPasswordScreenContract;
			context: DescopeByosContext;
			next: DescopeFlowNext;
	  };

function errorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

export function isInvalidDescopeJwtFamily(error: unknown): boolean {
	return /E064006|JWT family ID invalidated/i.test(errorText(error));
}

export function isExpiredDescopeOauthCallback(error: unknown): boolean {
	return /E061301|Failed to exchange OAuth code/i.test(errorText(error));
}

export function inboundConsentFlowFailure(
	error: unknown,
): InboundConsentFlowFailure {
	if (isInvalidDescopeJwtFamily(error)) return "invalid-session";
	if (isExpiredDescopeOauthCallback(error)) return "expired-callback";
	return "unknown";
}

export function inboundConsentFlowError(result: unknown): unknown | null {
	const record = scopeRecord(result);
	if (!record) return null;
	if (record.ok === false) return record.error ?? record;
	return record.error ?? null;
}

export function inboundConsentContextError(
	context: Record<string, unknown>,
): unknown | null {
	return context.error ?? null;
}

export function inboundConsentDecisionError(error: unknown): string {
	const details =
		typeof error === "object" && error !== null
			? (error as { code?: unknown; status?: unknown })
			: null;
	if (details?.code === "UNAUTHORIZED" || details?.status === 401)
		return "Your Tedix session expired. Return to the application and sign in again.";
	if (details?.code === "FORBIDDEN" || details?.status === 403)
		return "This application or access selection could not be verified. Return to the application and check its OAuth client configuration and your organization access.";
	return "Could not save this consent decision. Please try again.";
}

export async function advanceInboundConsentFlow(
	next: DescopeFlowNext,
	interactionId: string,
	form: Record<string, unknown>,
): Promise<unknown | null> {
	try {
		return inboundConsentFlowError(await next(interactionId, form));
	} catch (error) {
		return error;
	}
}

export function inboundConsentTenant(url: string): string | undefined {
	try {
		return new URL(url).searchParams.get("tenant")?.trim() || undefined;
	} catch {
		return undefined;
	}
}

function trustedInboundConsentAuthorizationUrl(url: string): string | null {
	try {
		const candidate = new URL(url);
		if (
			candidate.protocol === "https:" &&
			["api.descope.com", "auth.tedix.dev"].includes(candidate.hostname) &&
			/\/authorize\/?$/.test(candidate.pathname)
		) {
			return candidate.href;
		}
	} catch {
		// An absent or non-URL referrer is normal under strict referrer policies.
	}
	return null;
}

/**
 * Stable return URL for any provider redirect started by this flow. Descope
 * reads `code` and `descope-login-flow` directly from `window.location`, then
 * removes them. Passing that one-time callback back as `redirectUrl` stores a
 * spent provider code in the running flow and makes a later redirect replay it.
 */
export function inboundConsentResourceUrl(
	locationUrl: string,
	authorizationUrl?: string | null,
): string | null {
	try {
		const resources = [
			locationUrl,
			...(authorizationUrl ? [authorizationUrl] : []),
		].flatMap((source) => {
			const params = new URL(source).searchParams;
			return [...params.getAll("resource"), ...params.getAll("oidc_resource")];
		});
		if (!resources.length) return null;
		const normalized = resources.map((resource) => {
			if (!resource || resource.length > 2048) return null;
			const url = new URL(resource);
			return url.protocol === "https:" &&
				!url.username &&
				!url.password &&
				!url.search &&
				!url.hash
				? url.toString()
				: null;
		});
		if (
			normalized.some((resource) => resource === null) ||
			new Set(normalized).size !== 1
		)
			return null;
		return normalized[0] ?? null;
	} catch {
		return null;
	}
}

export function inboundConsentCallbackUrl(
	locationUrl: string,
	authorizationUrl?: string | null,
): string {
	const source = new URL(locationUrl);
	const callback = new URL(source.pathname, source.origin);
	const tenant = source.searchParams.get("tenant")?.trim();
	if (tenant) callback.searchParams.set("tenant", tenant);
	const appId = source.searchParams.get("third_party_app_id")?.trim();
	if (appId && /^TPA[A-Za-z0-9_-]{1,252}$/.test(appId)) {
		callback.searchParams.set("third_party_app_id", appId);
	}
	const resource = inboundConsentResourceUrl(locationUrl, authorizationUrl);
	if (resource) callback.searchParams.set("resource", resource);
	return callback.toString();
}

function inboundConsentStateId(locationUrl: string): string | null {
	try {
		const stateId = new URL(locationUrl, "https://os.invalid").searchParams.get(
			"third_party_app_state_id",
		);
		return stateId && stateId.length <= 512 ? stateId : null;
	} catch {
		return null;
	}
}

function inboundConsentRecoveryStorageKey(locationUrl: string): string | null {
	const stateId = inboundConsentStateId(locationUrl);
	return stateId
		? `${INBOUND_CONSENT_RECOVERY_STORAGE_PREFIX}${stateId}`
		: null;
}

/**
 * The provider callback URL carries no state id, so the authorize URL is also
 * kept per application. Retrying replays that request, which issues a fresh
 * state id.
 */
function inboundConsentAppRecoveryStorageKey(
	locationUrl: string,
): string | null {
	try {
		const appId = new URL(locationUrl).searchParams
			.get("third_party_app_id")
			?.trim();
		return appId && /^TPA[A-Za-z0-9_-]{1,252}$/.test(appId)
			? `${INBOUND_CONSENT_RECOVERY_STORAGE_PREFIX}app:${appId}`
			: null;
	} catch {
		return null;
	}
}

/**
 * Preserve the immutable Descope `/authorize` request across the external IdP
 * round trip. Only the opaque transaction URL is stored; provider codes,
 * session tokens, and callback parameters are never persisted.
 */
export function inboundConsentRecoveryUrl(
	locationUrl: string,
	referrerUrl: string,
	storage: ConsentRecoveryStorage,
): string | null {
	const storageKey = inboundConsentRecoveryStorageKey(locationUrl);
	const appStorageKey = inboundConsentAppRecoveryStorageKey(locationUrl);
	const trustedReferrer = trustedInboundConsentAuthorizationUrl(referrerUrl);
	if (trustedReferrer) {
		for (const key of [storageKey, appStorageKey]) {
			if (!key) continue;
			try {
				storage.setItem(key, trustedReferrer);
			} catch {
				// Storage may be denied; the current document can still recover.
			}
		}
		return trustedReferrer;
	}
	const key = storageKey ?? appStorageKey;
	if (!key) return null;
	try {
		return trustedInboundConsentAuthorizationUrl(storage.getItem(key) ?? "");
	} catch {
		return null;
	}
}

function scopeRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function requestedScopes(context: Record<string, unknown>): unknown {
	const data = scopeRecord(context.data);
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
): string[] {
	if (options.selectionRevoked) return [];
	if (options.selectedTenantIds.length)
		return options.selectedTenantIds.filter((id) =>
			eligible.some((organization) => organization.id === id),
		);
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
	const existing = selectedTenantIds ? {} : (scopeRecord(context.form) ?? {});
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

/** A session JWT that will not expire during the request it authorizes. */
export function inboundConsentSessionJwtUsable(
	jwt: string | null | undefined,
	nowMs = Date.now(),
): jwt is string {
	if (!jwt) return false;
	try {
		const payload = JSON.parse(
			atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
		) as { exp?: unknown };
		return (
			typeof payload.exp === "number" && payload.exp * 1000 > nowMs + 30_000
		);
	} catch {
		return false;
	}
}

function sessionTenantHint(jwt: string | null | undefined): string | undefined {
	if (!inboundConsentSessionJwtUsable(jwt)) return undefined;
	try {
		const payload = JSON.parse(
			atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
		) as { dct?: unknown };
		return typeof payload.dct === "string" ? payload.dct : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Consent API calls carry the browser's Descope session, so a browser with
 * no Tedix OS session can still list workspaces and stage the organization
 * choice. The page signs a fresh browser in before the flow starts, because a
 * sign-in inside the flow leaves no session until the flow ends. When the SDK
 * holds no usable token, one refresh reads it from the auth-host cookie.
 */
function useInboundConsentApi() {
	const descope = useDescope();
	const { sessionToken } = useSession();
	const [sessionTenant, setSessionTenant] = useState(() =>
		sessionTenantHint(sessionToken),
	);
	const sessionTokenRef = useRef(sessionToken);
	sessionTokenRef.current = sessionToken;
	const consentApi = useMemo(() => {
		let refreshing: Promise<string> | null = null;
		return createInboundConsentApi(async () => {
			if (inboundConsentSessionJwtUsable(sessionTokenRef.current)) {
				setSessionTenant(sessionTenantHint(sessionTokenRef.current));
				return sessionTokenRef.current;
			}
			refreshing ??= descope
				.refresh(undefined, false)
				.then((result) => {
					const jwt = result.ok ? result.data?.sessionJwt : undefined;
					if (!jwt) throw new Error("Consent sign-in unavailable");
					setSessionTenant(sessionTenantHint(jwt));
					return jwt;
				})
				.finally(() => {
					refreshing = null;
				});
			return refreshing;
		});
	}, [descope]);
	return { consentApi, sessionTenant };
}

function GroupedConsentScreen({
	state,
	tenant,
	clientId,
	resourceUrl,
	onFlowError,
}: {
	state: ConsentScreenState;
	tenant?: string;
	clientId: string | null;
	resourceUrl: string | null;
	onFlowError: (error: unknown) => void;
}) {
	const descope = useDescope();
	const { user } = useUser();
	const { consentApi, sessionTenant } = useInboundConsentApi();
	const [consentOptions, setConsentOptions] = useState<{
		supportedScopes: string[];
		existingScopes: string[];
		selectedTenantIds: string[];
		selectionRevoked?: true;
	} | null>(null);
	const [optionsError, setOptionsError] = useState(false);
	const [optionsReload, setOptionsReload] = useState(0);
	// Descope checks consented scopes against this specific OAuth request.
	const requestedScopeNames = useMemo(
		() => state.scopes.map((scope) => scope.name),
		[state.scopes],
	);
	const offeredScopes = useMemo(
		() =>
			normalizeConsentPermissions(
				consentOptions
					? offeredConsentScopeNames(
							consentOptions.supportedScopes,
							requestedScopeNames,
						)
					: [],
			),
		[consentOptions, requestedScopeNames],
	);
	const selectableScopes = offeredScopes.filter(
		(scope) => scope.name !== "platform:admin",
	);
	const resourceOffersPlatformAdministration = offeredScopes.some(
		(scope) => scope.name === "platform:admin",
	);
	const consentEmail = user?.email?.trim().toLowerCase() ?? "";
	const [platformRole, setPlatformRole] = useState<{
		email: string;
		status: "checking" | "eligible" | "ineligible" | "unavailable";
	}>({ email: "", status: "checking" });
	const platformEligible =
		platformRole.email === consentEmail && platformRole.status === "eligible";
	const [roleReload, setRoleReload] = useState(0);
	const [platformAdministration, setPlatformAdministration] = useState(false);
	const canSelectPlatformAdministration =
		platformEligible && resourceOffersPlatformAdministration;
	const clientUrl = clientId ? URL.parse(clientId) : null;
	const clientHost = clientUrl?.protocol === "https:" ? clientUrl.host : null;
	useEffect(() => {
		let active = true;
		setPlatformAdministration(false);
		setPlatformRole({ email: consentEmail, status: "checking" });
		void descope.me().then(
			(result) => {
				if (!active) return;
				const matches =
					Boolean(consentEmail) &&
					result.data?.email?.trim().toLowerCase() === consentEmail;
				setPlatformRole({
					email: consentEmail,
					status:
						!result.ok || !matches
							? "unavailable"
							: result.data?.roleNames?.includes("platform-admin")
								? "eligible"
								: "ineligible",
				});
			},
			() => {
				if (active)
					setPlatformRole({ email: consentEmail, status: "unavailable" });
			},
		);
		return () => {
			active = false;
		};
	}, [consentEmail, descope, roleReload]);
	const [step, setStep] = useState<ConsentStep>("permissions");
	const stepIndex = CONSENT_STEPS.findIndex(({ id }) => id === step);
	const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
	const approvedPermissions = selectedConsentPermissions(
		offeredScopes,
		selectedScopes,
		platformEligible,
		platformAdministration,
	);
	const [scopePreset, setScopePreset] = useState<HumanConsentPreset>("minimal");
	const [permissionsExpanded, setPermissionsExpanded] = useState(false);
	const [organizationSearch, setOrganizationSearch] = useState("");
	const headingRef = useRef<HTMLHeadingElement>(null);
	useEffect(() => {
		let active = true;
		setConsentOptions(null);
		setOptionsError(false);
		setPlatformAdministration(false);
		if (!clientId || !resourceUrl) {
			setOptionsError(true);
			return;
		}
		void consentApi
			.getMcpConsentOptions({ clientId, resourceUrl })
			.then((options) => {
				if (!active) return;
				setConsentOptions(options);
				const offered = normalizeConsentPermissions(
					offeredConsentScopeNames(
						options.supportedScopes,
						requestedScopeNames,
					),
				).filter((scope) => scope.name !== "platform:admin");
				const stepUp = options.existingScopes.length > 0;
				setScopePreset(stepUp ? "custom" : "minimal");
				setPermissionsExpanded(stepUp);
				setSelectedScopes(
					stepUp
						? offered
								.filter(
									(scope) =>
										options.existingScopes.includes(scope.name) ||
										state.scopes.some(
											(requested) => requested.name === scope.name,
										),
								)
								.map((scope) => scope.name)
						: selectConsentPreset(offered, "minimal"),
				);
			})
			.catch(() => {
				if (active) setOptionsError(true);
			});
		return () => {
			active = false;
		};
	}, [
		consentApi,
		clientId,
		resourceUrl,
		state.scopes,
		requestedScopeNames,
		optionsReload,
	]);
	const [organizations, setOrganizations] = useState<
		Array<{ id: string; name: string }>
	>([]);
	const [organizationsLoading, setOrganizationsLoading] = useState(true);
	const [organizationsError, setOrganizationsError] = useState(false);
	const [organizationsReload, setOrganizationsReload] = useState(0);
	const [selectedTenantIds, setSelectedTenantIds] = useState<string[]>([]);
	const [directoryReload, setDirectoryReload] = useState(0);
	const [workspaceDirectory, setWorkspaceDirectory] = useState<{
		eligibleTenants: Set<string> | null;
		error: boolean;
	} | null>(null);
	useEffect(() => {
		let active = true;
		setWorkspaceDirectory({
			eligibleTenants: null,
			error: false,
		});
		void consentApi
			.listMyWorkspaces({ limit: 100, offset: 0 })
			.then((result) => {
				if (!active) return;
				setWorkspaceDirectory({
					eligibleTenants: new Set(
						result.data
							.filter(
								(workspace) =>
									workspace.org.provisionComplete &&
									workspace.surfaces.some(
										(surface) =>
											surface.surface === "mcp" &&
											surface.provisioned &&
											Boolean(surface.canonicalUrl),
									),
							)
							.map((workspace) => workspace.org.descopeTenantId)
							.filter((id): id is string => Boolean(id)),
					),
					error: false,
				});
			})
			.catch(() => {
				if (active) {
					setWorkspaceDirectory({
						eligibleTenants: null,
						error: true,
					});
				}
			});
		return () => {
			active = false;
		};
	}, [consentApi, directoryReload]);
	const currentDirectory = workspaceDirectory;
	const eligibleTenants =
		currentDirectory?.eligibleTenants ?? new Set<string>();
	const directoryLoading =
		!currentDirectory?.eligibleTenants && !currentDirectory?.error;
	const directoryError = Boolean(currentDirectory?.error);
	const visibleOrganizations = organizations.filter((organization) =>
		eligibleTenants.has(organization.id),
	);
	const bulkOrganizationIds = firstConsentOrganizationIds(visibleOrganizations);
	const selectedOrganizations = visibleOrganizations.filter((organization) =>
		selectedTenantIds.includes(organization.id),
	);
	const searchTerm = organizationSearch.trim().toLowerCase();
	const matchingOrganizations = visibleOrganizations.filter((organization) =>
		organization.name.toLowerCase().includes(searchTerm),
	);
	const selectedOrganizationsValid = selectedTenantIds.every((id) =>
		visibleOrganizations.some((organization) => organization.id === id),
	);
	useEffect(() => {
		let active = true;
		setOrganizations([]);
		setSelectedTenantIds([]);
		if (!currentDirectory?.eligibleTenants || !consentOptions) {
			setOrganizationsLoading(false);
			setOrganizationsError(false);
			return;
		}
		const eligibleTenantIds = [...currentDirectory.eligibleTenants];
		if (eligibleTenantIds.length === 0) {
			setOrganizationsLoading(false);
			setOrganizationsError(false);
			return;
		}
		setOrganizationsLoading(true);
		setOrganizationsError(false);
		void (async () => {
			const tenants: Array<{ id: string; name: string }> = [];
			// Descope rejects myTenants requests containing more than ten IDs.
			for (let offset = 0; offset < eligibleTenantIds.length; offset += 10) {
				if (!active) return [];
				const result = await descope.myTenants(
					eligibleTenantIds.slice(offset, offset + 10),
				);
				if (!result.ok || !result.data) {
					throw new Error("Organization lookup unavailable");
				}
				tenants.push(...result.data.tenants);
			}
			return tenants;
		})()
			.then((tenants) => {
				if (!active) return;
				setOrganizations(tenants.map(({ id, name }) => ({ id, name })));
				setSelectedTenantIds(
					defaultConsentOrganizationIds(
						consentOptions,
						tenants,
						tenant ?? sessionTenant,
					),
				);
				setOrganizationsError(false);
				setOrganizationsLoading(false);
			})
			.catch(() => {
				if (active) {
					setOrganizations([]);
					setOrganizationsError(true);
					setOrganizationsLoading(false);
				}
			});
		return () => {
			active = false;
		};
	}, [
		descope,
		tenant,
		sessionTenant,
		organizationsReload,
		currentDirectory?.eligibleTenants,
		consentOptions,
	]);
	const [submitting, setSubmitting] = useState<"authorize" | "cancel" | null>(
		null,
	);
	const submissionStarted = useRef(false);
	const [completionDelayed, setCompletionDelayed] = useState(false);
	const [decisionError, setDecisionError] = useState<string | null>(null);
	const canAuthorize =
		Boolean(consentOptions) &&
		!optionsError &&
		!organizationsLoading &&
		!directoryLoading &&
		!organizationsError &&
		!directoryError &&
		approvedPermissions.length > 0 &&
		selectedTenantIds.length > 0 &&
		selectedTenantIds.length <= 10 &&
		JSON.stringify(selectedTenantIds).length <= 500 &&
		selectedOrganizationsValid;
	useEffect(() => {
		if (!submitting) return;
		const timeout = window.setTimeout(() => setCompletionDelayed(true), 15_000);
		return () => window.clearTimeout(timeout);
	}, [submitting]);
	useEffect(() => {
		headingRef.current?.focus();
	}, [step]);
	const continueFlow = async (
		kind: "authorize" | "cancel",
		interactionId: string,
	) => {
		if (submissionStarted.current) return;
		if (kind === "authorize" && !canAuthorize) return;
		submissionStarted.current = true;
		setSubmitting(kind);
		setDecisionError(null);
		let consentRevision: string | undefined;
		if (kind === "authorize") {
			if (!clientId || !resourceUrl) {
				setDecisionError(
					"This access request is incomplete. Return to the application and try again.",
				);
				submissionStarted.current = false;
				setSubmitting(null);
				return;
			}
			try {
				if (kind === "authorize") {
					const staged = await consentApi.stageMultiOrgMcpConsent({
						clientId,
						resourceUrl,
						selectedTenantIds,
						approvedScopes: approvedPermissions
							.filter(
								(scope) => !["openid", "offline_access"].includes(scope.name),
							)
							.map((scope) => scope.name),
					});
					consentRevision = staged.revision;
				}
			} catch (error) {
				setDecisionError(inboundConsentDecisionError(error));
				submissionStarted.current = false;
				setSubmitting(null);
				return;
			}
		}
		const flowError = await advanceInboundConsentFlow(
			state.next,
			interactionId,
			consentForm(
				state.context,
				approvedPermissions,
				selectedTenantIds,
				consentRevision,
			),
		);
		if (flowError) onFlowError(flowError);
		// The SDK owns the following screens and redirect. Keep the interaction
		// disabled until this screen unmounts; resolving next is not CLI completion.
	};

	return (
		<main className="consent-page">
			<Card className="w-full max-w-156">
				<CardHeader className="gap-2.5">
					<div className="flex items-center justify-between gap-3">
						<TedixBrandLogo />
						{clientId ? (
							<PopoverRoot>
								<PopoverTrigger
									render={
										<Button
											variant="ghost"
											size="icon"
											aria-label="Application details"
										/>
									}
								>
									<Info aria-hidden="true" />
								</PopoverTrigger>
								<PopoverContent align="end" className="grid w-80 gap-2 p-3">
									<PopoverTitle>Application details</PopoverTitle>
									<Text role="body" tone="secondary" className="break-all">
										Application ID: {clientId}
									</Text>
									{platformRole.status === "unavailable" ? (
										<>
											<Text role="body" tone="secondary">
												Your current account permissions could not be verified.
											</Text>
											<Button
												variant="outline"
												className="justify-self-start"
												onClick={() => setRoleReload((value) => value + 1)}
											>
												Retry permission check
											</Button>
										</>
									) : null}
								</PopoverContent>
							</PopoverRoot>
						) : null}
					</div>
					<ConsentProgress step={step} />
					<CardTitle
						ref={headingRef}
						tabIndex={-1}
						className="type-tedix-dialog"
					>
						{CONSENT_STEPS[stepIndex]?.title}
					</CardTitle>
					{clientHost ? (
						<Text role="body" className="wrap-anywhere">
							{clientHost} is requesting access.
						</Text>
					) : null}
					{user?.email ? (
						<Text role="body" tone="secondary" className="wrap-anywhere">
							Signed in as {user.email}
						</Text>
					) : null}
				</CardHeader>
				<CardContent className="grid grid-cols-1 gap-3">
					{decisionError ? (
						<Text role="body" tone="error">
							{decisionError}
						</Text>
					) : null}
					{submitting ? (
						<div role="status">
							<Text role="body" tone="secondary">
								{submitting === "cancel"
									? completionDelayed
										? "Cancellation is taking longer than expected. Return to the application that requested access to check the result."
										: "Completing cancellation. Return to the application that requested access to check the result."
									: completionDelayed
										? "Authorization is taking longer than expected. Return to the application that requested access to check the result before starting a new login. Your consent may already have been recorded."
										: "Completing your request. Wait for the application that requested access to confirm authorization."}
							</Text>
						</div>
					) : null}
					{step === "permissions" ? (
						<>
							{!consentOptions && !optionsError ? (
								<LoadingArea label="Loading permission choices" />
							) : null}
							{optionsError ? (
								<>
									<Text role="body" tone="error">
										Could not verify permission choices. Nothing has been
										approved.
									</Text>
									<Button
										variant="outline"
										onClick={() => setOptionsReload((count) => count + 1)}
									>
										Retry permission choices
									</Button>
								</>
							) : null}
							{selectableScopes.length > 0 ? (
								<div className="grid gap-2">
									<ConsentPresets
										options={["minimal", "read", "tasks", "all", "custom"]}
										value={scopePreset}
										disabled={Boolean(submitting)}
										onChange={(preset) => {
											setScopePreset(preset);
											setPermissionsExpanded(preset === "custom");
											if (preset !== "custom")
												setSelectedScopes(
													selectConsentPreset(selectableScopes, preset),
												);
										}}
									/>
									<ConsentSelectionSummary
										selected={selectableScopes.filter(({ name }) =>
											selectedScopes.includes(name),
										)}
										total={selectableScopes.length}
									/>
								</div>
							) : null}
							{canSelectPlatformAdministration ? (
								<PlatformAdministrationWarning
									checked={platformAdministration}
									disabled={Boolean(submitting)}
									onChange={setPlatformAdministration}
								/>
							) : null}
							{selectableScopes.length > 0 ? (
								<Collapsible
									open={permissionsExpanded}
									onOpenChange={setPermissionsExpanded}
								>
									<CollapsibleDefaultTrigger className="w-full">
										Individual permissions
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent className="[&>div]:grid [&>div]:gap-2">
										{[false, true].map((alreadyAllowed) => {
											const permissions = selectableScopes.filter(
												(scope) =>
													consentOptions?.existingScopes.includes(
														scope.name,
													) === alreadyAllowed,
											);
											if (!permissions.length) return null;
											return (
												<section
													key={String(alreadyAllowed)}
													aria-label={
														alreadyAllowed
															? "Already allowed"
															: "New permissions"
													}
												>
													{consentOptions?.existingScopes.length ? (
														<Text as="h4" role="body" weight="semibold">
															{alreadyAllowed
																? "Already allowed"
																: "New permissions"}
														</Text>
													) : null}
													<ConsentPermissionGroups
														permissions={permissions}
														expandHighRisk={false}
														selectedScopes={selectedScopes}
														onSelectionChange={(scopes) => {
															setScopePreset("custom");
															setSelectedScopes((selected) => [
																...selected.filter(
																	(name) =>
																		!permissions.some(
																			(permission) => permission.name === name,
																		),
																),
																...scopes,
															]);
														}}
													/>
												</section>
											);
										})}
										<Button
											variant="ghost"
											className="justify-self-start"
											disabled={selectedScopes.length === 0}
											onClick={() => {
												setScopePreset("custom");
												setSelectedScopes([]);
											}}
										>
											Clear organization permissions
										</Button>
									</CollapsibleDefaultContent>
								</Collapsible>
							) : null}
							<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
								<Button
									variant="outline"
									disabled={Boolean(submitting)}
									loading={submitting === "cancel"}
									onClick={() =>
										void continueFlow(
											"cancel",
											INBOUND_CONSENT_CANCEL_INTERACTION,
										)
									}
								>
									Cancel
								</Button>
								<Button
									disabled={Boolean(submitting) || !consentOptions}
									onClick={() => setStep("organizations")}
								>
									Choose organizations
								</Button>
							</div>
						</>
					) : step === "organizations" ? (
						<>
							<Text role="label" tone="secondary">
								{selectedTenantIds.length} selected · Up to 10
							</Text>
							<ConsentOrganizationChips organizations={selectedOrganizations} />
							{visibleOrganizations.length > 0 ? (
								<Input
									type="search"
									aria-label="Search organizations"
									placeholder="Search organizations…"
									value={organizationSearch}
									onChange={(event) =>
										setOrganizationSearch(event.target.value)
									}
								/>
							) : null}
							{!searchTerm ? (
								<div className="flex flex-wrap gap-2">
									<Button
										variant="outline"
										disabled={
											bulkOrganizationIds.length === 0 ||
											JSON.stringify(bulkOrganizationIds).length > 500 ||
											Boolean(submitting)
										}
										onClick={() => setSelectedTenantIds(bulkOrganizationIds)}
									>
										{visibleOrganizations.length > 10
											? "Select first 10"
											: "Select all current"}
									</Button>
									<Button
										variant="ghost"
										disabled={
											selectedTenantIds.length === 0 || Boolean(submitting)
										}
										onClick={() => setSelectedTenantIds([])}
									>
										Clear selection
									</Button>
								</div>
							) : null}
							<Text role="body" tone="secondary">
								Organizations you join later are not included.
							</Text>
							{organizationsLoading || directoryLoading ? (
								<LoadingArea
									className="h-20"
									size="base"
									label="Loading your organizations"
								/>
							) : null}
							{organizationsError || directoryError ? (
								<Text role="body" tone="error">
									Could not load your organizations. Please try again.
								</Text>
							) : null}
							{organizationsError || directoryError ? (
								<Button
									variant="outline"
									onClick={() => {
										setOrganizationsReload((count) => count + 1);
										setDirectoryReload((count) => count + 1);
									}}
								>
									Retry
								</Button>
							) : null}
							{matchingOrganizations.length > 0 ? (
								<Surface className="grid max-h-80 gap-3 overflow-y-auto p-3">
									{matchingOrganizations.map((organization) => (
										<Checkbox
											key={organization.id}
											checked={selectedTenantIds.includes(organization.id)}
											disabled={
												Boolean(submitting) ||
												(!selectedTenantIds.includes(organization.id) &&
													selectedTenantIds.length >= 10)
											}
											onCheckedChange={(checked) =>
												setSelectedTenantIds((current) =>
													checked
														? current.includes(organization.id)
															? current
															: [...current, organization.id]
														: current.filter((id) => id !== organization.id),
												)
											}
											label={
												<span className="min-w-0 wrap-anywhere">
													{organization.name}
												</span>
											}
										/>
									))}
								</Surface>
							) : null}
							{visibleOrganizations.length > 0 &&
							matchingOrganizations.length === 0 ? (
								<Text role="body" tone="secondary">
									No organizations match your search.
								</Text>
							) : null}
							{!organizationsLoading &&
							!directoryLoading &&
							!organizationsError &&
							!directoryError &&
							visibleOrganizations.length === 0 ? (
								<Text role="body" tone="error">
									No eligible organizations were found for this account.
								</Text>
							) : null}
							<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
								<Button
									variant="outline"
									onClick={() => setStep("permissions")}
								>
									Back
								</Button>
								<Button
									disabled={
										selectedTenantIds.length === 0 ||
										!selectedOrganizationsValid ||
										selectedTenantIds.length > 10 ||
										JSON.stringify(selectedTenantIds).length > 500
									}
									onClick={() => setStep("review")}
								>
									Review access
								</Button>
							</div>
						</>
					) : (
						<>
							<Text role="body" tone="secondary">
								Authorizing gives this application the access shown below. You
								can manage it later in Connected applications.
							</Text>
							<Surface className="grid gap-1 p-3">
								<div className="flex items-center justify-between gap-2">
									<Text as="h3" role="body" weight="semibold">
										Organization access
									</Text>
									<Button
										variant="ghost"
										size="sm"
										aria-label="Edit organization access"
										disabled={Boolean(submitting)}
										onClick={() => setStep("organizations")}
									>
										Edit
									</Button>
								</div>
								<ConsentOrganizationChips
									organizations={selectedOrganizations}
								/>
							</Surface>
							<div className="flex items-center justify-between gap-2">
								<Text as="h3" role="body" weight="semibold">
									Permissions
								</Text>
								<Button
									variant="ghost"
									size="sm"
									aria-label="Edit permissions"
									disabled={Boolean(submitting)}
									onClick={() => {
										setPermissionsExpanded(true);
										setStep("permissions");
									}}
								>
									Edit
								</Button>
							</div>
							{approvedPermissions.length > 0 ? (
								<ConsentReviewPermissions permissions={approvedPermissions} />
							) : (
								<Text role="body" tone="error">
									Choose at least one permission to authorize this application.
								</Text>
							)}
							<div className="flex flex-wrap justify-end gap-2 border-kumo-line border-t pt-3">
								<Button
									variant="ghost"
									disabled={Boolean(submitting)}
									onClick={() => setStep("organizations")}
								>
									Back
								</Button>
								<Button
									variant="outline"
									disabled={Boolean(submitting)}
									loading={submitting === "cancel"}
									onClick={() =>
										void continueFlow(
											"cancel",
											INBOUND_CONSENT_CANCEL_INTERACTION,
										)
									}
								>
									{submitting === "cancel" ? "Cancelling…" : "Cancel"}
								</Button>
								<Button
									disabled={Boolean(submitting) || !canAuthorize}
									loading={submitting === "authorize"}
									onClick={() =>
										void continueFlow(
											"authorize",
											INBOUND_CONSENT_AUTHORIZE_INTERACTION,
										)
									}
								>
									{submitting === "authorize" ? "Authorizing…" : "Authorize"}
								</Button>
							</div>
						</>
					)}
				</CardContent>
			</Card>
		</main>
	);
}

function InboundConsentFlow() {
	const descope = useDescope();
	const recoveryUrl = useRef(
		inboundConsentRecoveryUrl(
			window.location.href,
			document.referrer,
			window.sessionStorage,
		),
	);
	const callbackUrl = useRef(
		inboundConsentCallbackUrl(window.location.href, recoveryUrl.current),
	);
	const clientReference = useRef(
		inboundConsentClientReference(recoveryUrl.current, window.location.href),
	);
	const tenant = useMemo(() => inboundConsentTenant(window.location.href), []);
	const flowId = INBOUND_CONSENT_FLOW_ID;
	const [customScreen, setCustomScreen] =
		useState<InboundCustomScreenState | null>(null);
	const [flowError, setFlowError] = useState<InboundConsentFlowFailure | null>(
		null,
	);
	const [recovering, setRecovering] = useState(false);
	const onScreenUpdate = useCallback(
		(
			screenName: string,
			context: Record<string, unknown>,
			next: DescopeFlowNext,
		) => {
			const contract = resolveDescopePasswordScreen(flowId, screenName);
			if (contract) {
				// Wrong-password context errors are retryable on this exact screen;
				// they are not a failed OAuth finish or invalid refresh family.
				setCustomScreen({ kind: "password", contract, context, next });
				return true;
			}
			const contextError = inboundConsentContextError(context);
			if (contextError) {
				setCustomScreen(null);
				setFlowError(inboundConsentFlowFailure(contextError));
				return true;
			}
			if (isTedixByosLoginScreen(screenName)) {
				setCustomScreen({
					kind: "login",
					context: context as DescopeByosContext,
					next,
				});
				return true;
			}
			if (screenName === DESCOPE_OTP_SCREEN_NAME) {
				setCustomScreen({
					kind: "otp",
					context: context as DescopeByosContext,
					next,
				});
				return true;
			}
			if (!INBOUND_CONSENT_SCREEN_NAMES.has(screenName)) {
				setCustomScreen(null);
				return false;
			}
			const scopes = inboundConsentRequestedPermissions(context);
			if (!scopes) {
				setCustomScreen(null);
				setFlowError("lost-request");
				return true;
			}
			setCustomScreen({ kind: "consent", context, next, scopes });
			return true;
		},
		[flowId],
	);
	const recoverSession = async () => {
		if (recovering) return;
		setRecovering(true);
		if (flowError === "invalid-session") {
			try {
				// Clear only a known-invalid refresh family before replaying the original
				// immutable authorization transaction. An OAuth-code failure does not
				// invalidate an otherwise healthy central browser session.
				await descope.logout();
			} catch {
				// Logout is best-effort when the family is already invalid.
			}
		}
		window.location.replace(recoveryUrl.current ?? "/account/organizations");
	};

	if (flowError) {
		return (
			<IdentityJourneyFrame
				title={
					flowError === "invalid-session"
						? "Sign in again to authorize"
						: flowError === "expired-callback"
							? "Authorization request expired"
							: flowError === "lost-request"
								? "Restart this authorization"
								: "Authorization could not continue"
				}
				description={
					flowError === "lost-request"
						? recoveryUrl.current
							? "This page was reloaded or reopened, so the requested permissions are no longer available. Nothing was approved. Retry to load the original request again."
							: "This page was reloaded or reopened, so the requested permissions are no longer available. Nothing was approved. Start the connection again from the application that requested access."
						: flowError === "invalid-session"
							? "Your sign-in session is no longer valid. Authorization could not finish; consent may already have been recorded. Sign in again to resume this request."
							: flowError === "expired-callback"
								? recoveryUrl.current
									? "This one-time sign-in callback was already used or expired. Return to the application that requested access to check the result before retrying the preserved authorization request."
									: "This one-time sign-in callback was already used or expired. Return to the application that requested access to check the result. If login did not complete, start a new login."
								: "Authorization could not finish. Consent may already have been recorded. Return to the application that requested access to check the result before retrying."
				}
			>
				<Button disabled={recovering} onClick={() => void recoverSession()}>
					{recovering
						? "Preparing authorization…"
						: recoveryUrl.current
							? flowError === "invalid-session"
								? "Sign in and retry"
								: "Retry authorization"
							: "Return to Tedix OS"}
				</Button>
			</IdentityJourneyFrame>
		);
	}

	return (
		<>
			<div hidden={Boolean(customScreen)}>
				<IdentityJourneyFrame
					title="Authorize access"
					description="Sign in to review the access requested by this application."
				>
					<Descope
						flowId={flowId}
						tenant={tenant}
						redirectUrl={callbackUrl.current}
						onScreenUpdate={onScreenUpdate}
						onError={(event) =>
							setFlowError(inboundConsentFlowFailure(event.detail))
						}
					/>
				</IdentityJourneyFrame>
			</div>
			{customScreen?.kind === "login" ? (
				<IdentityJourneyFrame
					title="Authorize access"
					description="Sign in to review the access requested by this application."
				>
					<TedixByosLoginScreen
						context={customScreen.context}
						interactions={DESCOPE_LOGIN_INTERACTIONS[flowId]}
						next={customScreen.next}
					/>
				</IdentityJourneyFrame>
			) : null}
			{customScreen?.kind === "password" ? (
				<IdentityJourneyFrame
					title="Authorize access"
					description="Sign in to review the access requested by this application."
				>
					<TedixByosPasswordScreen
						key={customScreen.contract.mode}
						{...customScreen}
					/>
				</IdentityJourneyFrame>
			) : null}
			{customScreen?.kind === "otp" ? (
				<IdentityJourneyFrame
					title="Check your email"
					description="Verify your email to continue reviewing this access request."
				>
					<TedixByosOtpScreen
						context={customScreen.context}
						next={customScreen.next}
					/>
				</IdentityJourneyFrame>
			) : null}
			{customScreen?.kind === "consent" ? (
				<GroupedConsentScreen
					key={JSON.stringify(customScreen.scopes)}
					state={customScreen}
					tenant={tenant}
					clientId={clientReference.current}
					resourceUrl={inboundConsentResourceUrl(callbackUrl.current)}
					onFlowError={(error) =>
						setFlowError(inboundConsentFlowFailure(error))
					}
				/>
			) : null}
		</>
	);
}

/** OTP screen ids for the pre-flow email sign-in, which drives the Descope API. */
const CONSENT_SIGN_IN_OTP_INTERACTIONS = {
	verify: "verify",
	resend: "resend",
	back: "back",
} as const;

const CONSENT_SIGN_IN_UNKNOWN_EMAIL =
	"No Tedix account uses this email address. Check the address, or ask your organization's admin to invite you.";

/**
 * Email-code sign-in for a browser with no Descope session. A sign-in inside
 * the consent flow leaves no session until that flow finishes, so the consent
 * screen could not load its choices. This sign-in ends with Descope's own
 * session cookie on the auth host; the consent flow that starts afterwards
 * finds that session, skips its sign-in, and its API calls carry it. It only
 * signs in existing users: connecting an agent needs an organization anyway.
 * An account with a password, such as a marketplace reviewer's, can choose
 * the password sign-in instead.
 */
function InboundConsentSignIn({ onSignedIn }: { onSignedIn: () => void }) {
	const descope = useDescope();
	const [email, setEmail] = useState<string | null>(null);
	const [password, setPassword] = useState(false);
	const [context, setContext] = useState<DescopeByosContext | undefined>();
	const sendCode = async (address: string) => {
		const result = await descope.otp.signIn.email(address);
		if (result.ok) return true;
		if (result.error?.errorCode !== "E062108") throw new Error("Code not sent");
		setContext({ error: CONSENT_SIGN_IN_UNKNOWN_EMAIL });
		return false;
	};
	if (password) {
		return (
			<InboundConsentPasswordSignIn
				onSignedIn={onSignedIn}
				onUseEmailCode={(error) => {
					setContext(error ? { error } : undefined);
					setPassword(false);
				}}
			/>
		);
	}
	if (!email) {
		return (
			<IdentityJourneyFrame
				title="Authorize access"
				description="Sign in to review the access requested by this application."
			>
				<TedixByosLoginScreen
					context={context}
					interactions={{ email: "email" }}
					next={async (_interaction, form) => {
						const address = String(form.email ?? "").trim();
						setContext(undefined);
						if (await sendCode(address)) setEmail(address);
					}}
				/>
				<Button
					type="button"
					variant="ghost"
					onClick={() => {
						setContext(undefined);
						setPassword(true);
					}}
				>
					Sign in with a password
				</Button>
			</IdentityJourneyFrame>
		);
	}
	return (
		<IdentityJourneyFrame
			title="Check your email"
			description="Verify your email to continue reviewing this access request."
		>
			<TedixByosOtpScreen
				interactions={CONSENT_SIGN_IN_OTP_INTERACTIONS}
				next={async (interaction, form) => {
					if (interaction === CONSENT_SIGN_IN_OTP_INTERACTIONS.back) {
						setEmail(null);
						return;
					}
					if (interaction === CONSENT_SIGN_IN_OTP_INTERACTIONS.resend) {
						await sendCode(email);
						return;
					}
					const result = await descope.otp.verify.email(
						email,
						String(form.code ?? ""),
					);
					if (!result.ok || !result.data?.sessionJwt) {
						throw new Error("Code not verified");
					}
					onSignedIn();
				}}
			/>
		</IdentityJourneyFrame>
	);
}

/**
 * Whether this page load continues a consent flow that is already running: a
 * return from an external sign-in provider, or an error Descope sends back.
 * Those must reach the flow; only a fresh authorization signs in first.
 */
function inboundConsentResumesFlow(locationUrl: string): boolean {
	try {
		const search = new URL(locationUrl).searchParams;
		return search.has("descope-login-flow") || search.has("error");
	} catch {
		return false;
	}
}

function SessionReadyInboundConsent() {
	const descope = useDescope();
	const [state, setState] = useState<"loading" | "sign-in" | "ready">(
		"loading",
	);
	useEffect(() => {
		let active = true;
		// One forced refresh hydrates the consent session from the auth-host
		// HttpOnly refresh cookie (the SDK persists nothing client-side, so
		// there is no app-host copy to guard against) and advances the central
		// broker lineage before the inbound-app flow takes over. Without a
		// session the person signs in here first; consent needs no Tedix OS
		// session because its API calls carry this Descope session.
		void descope
			.refresh(undefined, false)
			.then(
				(result) => Boolean(result.ok && result.data?.sessionJwt),
				() => false,
			)
			.then((signedIn) => {
				if (!active) return;
				setState(
					signedIn || inboundConsentResumesFlow(window.location.href)
						? "ready"
						: "sign-in",
				);
			});
		return () => {
			active = false;
		};
	}, [descope]);
	if (state === "loading") {
		return (
			<main className="centered-state" aria-busy="true">
				<TedixBrandLogo />
				<Loader size="base" />
				<p>Getting the access request ready…</p>
			</main>
		);
	}
	if (state === "sign-in") {
		return <InboundConsentSignIn onSignedIn={() => setState("ready")} />;
	}
	return <InboundConsentFlow />;
}

export function InboundConsentPage() {
	useDocumentTitle("Authorize access");
	// The serialized bootstrap owns the one Descope refresh needed to hydrate
	// consent, then the inbound-app flow owns the transaction through finish.
	return (
		<TedixDescopeProvider>
			<SessionReadyInboundConsent />
		</TedixDescopeProvider>
	);
}
