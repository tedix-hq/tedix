import { getDescopeManagement } from "../../../lib/descope-management";

function hasStaticOAuthOutboundAppShape(app: unknown): boolean {
	if (!app || typeof app !== "object") return false;
	const candidate = app as {
		authorizationUrl?: unknown;
		clientId?: unknown;
		tokenUrl?: unknown;
		useDcr?: unknown;
	};
	return (
		candidate.useDcr === false &&
		typeof candidate.clientId === "string" &&
		candidate.clientId.length > 0 &&
		(typeof candidate.authorizationUrl === "string" ||
			typeof candidate.tokenUrl === "string")
	);
}

export async function loadExistingStaticOAuthProvider(input: {
	env: CloudflareEnv;
	providerId: string;
}) {
	const client = getDescopeManagement(input.env, true);
	const response =
		await client.management.outboundApplication.loadAllApplications();
	if (!response.ok || !response.data) return null;
	const rawExisting = response.data.find((app) => app.id === input.providerId);
	if (!hasStaticOAuthOutboundAppShape(rawExisting)) return null;
	const existing = rawExisting as {
		id: string;
		name: string;
		description?: string;
		logo?: string;
		clientId?: string;
		authorizationUrl?: string;
		authorizationUrlParams?: Array<{
			key: string;
			value: string;
		}>;
		tokenUrl?: string;
		tokenUrlParams?: Array<{
			key: string;
			value: string;
		}>;
		revocationUrl?: string;
		discoveryUrl?: string;
		pkce?: boolean;
		defaultScopes?: string[];
		defaultRedirectUrl?: string;
		callbackDomain?: string;
		accessType?: "offline" | "online";
		prompt?: Array<"none" | "login" | "consent" | "select_account">;
		dcrUrl?: string;
	};
	return {
		id: existing.id,
		name: existing.name,
		...(existing.description
			? {
					description: existing.description,
				}
			: {}),
		...(existing.logo
			? {
					logo: existing.logo,
				}
			: {}),
		type: "oauth" as const,
		...(existing.clientId
			? {
					clientId: existing.clientId,
				}
			: {}),
		...(existing.authorizationUrl
			? {
					authorizationUrl: existing.authorizationUrl,
				}
			: {}),
		...(existing.authorizationUrlParams?.length
			? {
					authorizationUrlParams: existing.authorizationUrlParams,
				}
			: {}),
		...(existing.tokenUrl
			? {
					tokenUrl: existing.tokenUrl,
				}
			: {}),
		...(existing.tokenUrlParams?.length
			? {
					tokenUrlParams: existing.tokenUrlParams,
				}
			: {}),
		...(existing.revocationUrl
			? {
					revocationUrl: existing.revocationUrl,
				}
			: {}),
		...(existing.discoveryUrl
			? {
					discoveryUrl: existing.discoveryUrl,
				}
			: {}),
		...(existing.pkce !== undefined
			? {
					pkce: existing.pkce,
				}
			: {}),
		...(existing.defaultScopes?.length
			? {
					defaultScopes: existing.defaultScopes,
				}
			: {}),
		...(existing.defaultRedirectUrl
			? {
					defaultRedirectUrl: existing.defaultRedirectUrl,
				}
			: {}),
		...(existing.callbackDomain
			? {
					callbackDomain: existing.callbackDomain,
				}
			: {}),
		...(existing.accessType
			? {
					accessType: existing.accessType,
				}
			: {}),
		...(existing.prompt?.length
			? {
					prompt: existing.prompt,
				}
			: {}),
		useDcr: false,
		...(existing.dcrUrl
			? {
					dcrUrl: existing.dcrUrl,
				}
			: {}),
	};
}
