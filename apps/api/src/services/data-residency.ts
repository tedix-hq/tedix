import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import type {
	DataResidencyPolicy,
	ResidencyProvider,
} from "@tedix/api-contract/schemas/data-residency";
import type { DbClient } from "@tedix/db/client";
import {
	getOrganizationResidencyPolicy,
	listResidencyProviders,
} from "@tedix/db/queries/data-residency";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";

export class DataResidencyError extends Error {
	readonly providerRequestSent = false;
	constructor(
		readonly code:
			| "EU_PROVIDER_POOL_REQUIRED"
			| "EU_PROVIDER_ROUTE_REQUIRED"
			| "EU_PROVIDER_CREDENTIAL_REQUIRED"
			| "RESIDENCY_POLICY_UNAVAILABLE"
			/** The organization switched Tedix credits off; Tedix pays for no model call. */
			| "TEDIX_CREDITS_OFF",
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "DataResidencyError";
	}
}

const EU_RESIDENCY_PROVIDER = "azure-openai";

function isCurrentProvider(member: ResidencyProvider, now: number) {
	return member.enabled && Date.parse(member.expiresAt) > now;
}

function isCurrentEuProvider(member: ResidencyProvider, now: number) {
	return member.jurisdiction === "eu" && isCurrentProvider(member, now);
}

export function allowedResidencyProviders(
	members: ResidencyProvider[],
	mode: DataResidencyPolicy["mode"],
	now: number,
) {
	if (mode === "unrestricted") {
		const providers = members
			.filter((member) => isCurrentProvider(member, now))
			.map((member) => member.execution.provider);
		return [...new Set(providers)].sort();
	}

	return members.some(
		(member) =>
			isCurrentEuProvider(member, now) &&
			member.execution.provider === EU_RESIDENCY_PROVIDER &&
			!member.execution.autoRouting,
	)
		? [EU_RESIDENCY_PROVIDER]
		: [];
}

export function eligibleResidencyProvider(
	members: ResidencyProvider[],
	execution: ProviderExecutionIdentity,
	now: number,
	modality: "text" | "image" | "unknown" = "text",
) {
	const eligible = members.filter((member) => isCurrentEuProvider(member, now));
	if (!eligible.length)
		throw new DataResidencyError(
			"EU_PROVIDER_POOL_REQUIRED",
			"This organization requires EU model processing. An administrator must add an enabled EU-hosted provider/model to the provider catalog, with its exact regional endpoint, deployment, current processing evidence and credential reference.",
		);
	const sameModelRoute = (member: ResidencyProvider) => {
		const target = member.execution;
		return (
			modality !== "unknown" &&
			member.modalities.includes(modality) &&
			target.provider === execution.provider &&
			target.requestModel === execution.requestModel &&
			target.apiKind === execution.apiKind &&
			target.transportKind === execution.transportKind &&
			target.gatewayAccountId === execution.gatewayAccountId &&
			target.gatewayId === execution.gatewayId &&
			!target.autoRouting
		);
	};
	const member =
		eligible.find(
			(m) =>
				sameModelRoute(m) &&
				m.execution.providerOrigin === execution.providerOrigin,
		) ?? eligible.find(sameModelRoute);
	if (
		!member ||
		execution.autoRouting ||
		execution.provider !== EU_RESIDENCY_PROVIDER
	)
		throw new DataResidencyError(
			"EU_PROVIDER_ROUTE_REQUIRED",
			"This model route is not verified for EU processing. An administrator must configure a regional EU Azure OpenAI endpoint and deployment matching an enabled EU provider catalog entry. Global, unknown and adaptive fallback routes are blocked.",
		);
	return member;
}

const RESIDENCY_POLICY_READ_BACKOFF_MS = [100, 400, 1000, 2000];
const RESIDENCY_POLICY_JITTER_MS = 200;
const RESIDENCY_POLICY_CACHE_TTL_MS = 15 * 60 * 1000;

type ResidencyPolicyRow = Awaited<
	ReturnType<typeof getOrganizationResidencyPolicy>
>;

/**
 * Last policy this isolate read per organization. A D1 burst that outlasts
 * the retry window must not fail a turn for an organization whose setting is
 * already known; the verdict falls back to the last read, which keeps the
 * EU posture for an eu-mode organization and admits an unrestricted one.
 */
const lastKnownResidencyPolicy = new Map<
	string,
	{ policy: ResidencyPolicyRow; readAt: number }
>();

/** Test seam: forget every cached policy. */
export function resetResidencyPolicyCache() {
	lastKnownResidencyPolicy.clear();
}

/**
 * One busy D1 read must not fail a whole delegated turn before inference.
 * Jittered, bounded retries survive a burst; the fail-closed verdict stays
 * for an organization whose policy was never read in this isolate.
 */
async function readResidencyPolicyWithRetry(
	db: DbClient,
	organizationId: string,
	now: number,
): Promise<ResidencyPolicyRow> {
	for (let attempt = 0; ; attempt++) {
		try {
			const policy = await getOrganizationResidencyPolicy(db, organizationId);
			lastKnownResidencyPolicy.set(organizationId, { policy, readAt: now });
			return policy;
		} catch (error) {
			const delay = RESIDENCY_POLICY_READ_BACKOFF_MS[attempt];
			if (delay === undefined) {
				const known = lastKnownResidencyPolicy.get(organizationId);
				if (known && now - known.readAt <= RESIDENCY_POLICY_CACHE_TTL_MS)
					return known.policy;
				throw error;
			}
			await new Promise((resolve) =>
				setTimeout(
					resolve,
					delay + Math.floor(Math.random() * RESIDENCY_POLICY_JITTER_MS),
				),
			);
		}
	}
}

/**
 * Where a call admitted on the organization's own key, gateway or model route
 * is processed. A null gateway account means the call reaches the endpoint
 * directly, without Cloudflare AI Gateway in between.
 */
export type ResidencyDestination = Pick<
	ProviderExecutionIdentity,
	| "provider"
	| "requestModel"
	| "providerOrigin"
	| "providerResource"
	| "deployment"
	| "gatewayAccountId"
	| "gatewayId"
	| "autoRouting"
>;

/**
 * The verified EU catalog entry for the destination an organization's own
 * key, gateway or model route sends to. It must name the same provider,
 * endpoint (which carries the region), account and deployment, and cover every
 * modality the call can carry; a call through an AI Gateway must also name
 * that gateway. The organization's own credential pays, so the entry's
 * credential is not used.
 */
export function eligibleResidencyDestination(
	members: ResidencyProvider[],
	execution: ResidencyDestination,
	now: number,
	modalities: ReadonlyArray<"text" | "image" | "unknown">,
) {
	const eligible = members.filter((member) => isCurrentEuProvider(member, now));
	if (!eligible.length)
		throw new DataResidencyError(
			"EU_PROVIDER_POOL_REQUIRED",
			"This organization requires EU model processing. An administrator must add an enabled EU-hosted provider/model to the provider catalog, with its exact regional endpoint, deployment, current processing evidence and credential reference.",
		);
	const member = execution.autoRouting
		? undefined
		: eligible.find((candidate) => {
				const target = candidate.execution;
				return (
					!target.autoRouting &&
					modalities.length > 0 &&
					modalities.every(
						(modality) =>
							modality !== "unknown" && candidate.modalities.includes(modality),
					) &&
					target.provider === execution.provider &&
					target.providerOrigin === execution.providerOrigin &&
					target.providerResource === execution.providerResource &&
					(execution.gatewayAccountId === null ||
						(target.gatewayAccountId === execution.gatewayAccountId &&
							target.gatewayId === execution.gatewayId)) &&
					(target.deployment ?? target.requestModel) ===
						(execution.deployment ?? execution.requestModel)
				);
			});
	if (!member || !execution.providerOrigin)
		throw new DataResidencyError(
			"EU_PROVIDER_ROUTE_REQUIRED",
			`This organization requires EU model processing, and ${execution.providerOrigin ?? "this destination"} is not a verified EU endpoint for this model. An administrator must add the exact regional endpoint, account and deployment to the EU provider catalog with current processing evidence. No model request was sent.`,
		);
	return member;
}

async function readEuResidencyCatalog(
	db: DbClient,
	organizationId: string,
	now: number,
) {
	let policy;
	try {
		policy = await readResidencyPolicyWithRetry(db, organizationId, now);
	} catch {
		throw new DataResidencyError(
			"RESIDENCY_POLICY_UNAVAILABLE",
			"The organization's data residency setting could not be verified. No model request was sent. Retry when the setting is available.",
		);
	}
	if (!policy || policy.mode === "unrestricted") return null;
	if (policy.mode !== "eu")
		throw new DataResidencyError(
			"RESIDENCY_POLICY_UNAVAILABLE",
			"The organization's data residency setting is invalid. Ask an administrator to repair it.",
		);
	try {
		return { policy, members: await listResidencyProviders(db) };
	} catch {
		throw new DataResidencyError(
			"RESIDENCY_POLICY_UNAVAILABLE",
			"The EU provider catalog could not be verified. An administrator must repair the provider evidence/configuration. No model request was sent.",
		);
	}
}

/**
 * Residency of the final route a call or Attempt is admitted to when the
 * organization's own key, gateway or model route pays: null when the
 * organization is unrestricted, the verified EU entry when it requires EU
 * processing, and a `DataResidencyError` otherwise.
 */
export async function authorizeRouteResidency(input: {
	db: DbClient;
	organizationId: string;
	execution: ResidencyDestination;
	now: number;
	modalities: ReadonlyArray<"text" | "image" | "unknown">;
}) {
	const catalog = await readEuResidencyCatalog(
		input.db,
		input.organizationId,
		input.now,
	);
	if (!catalog) return null;
	return {
		policy: catalog.policy,
		member: eligibleResidencyDestination(
			catalog.members,
			input.execution,
			input.now,
			input.modalities,
		),
	};
}

export async function authorizeDataResidency(input: {
	db: DbClient;
	organizationId: string;
	execution: ProviderExecutionIdentity;
	masterKey?: string;
	now: number;
	modality?: "text" | "image" | "unknown";
}) {
	const catalog = await readEuResidencyCatalog(
		input.db,
		input.organizationId,
		input.now,
	);
	if (!catalog) return null;
	const { policy, members } = catalog;
	const member = eligibleResidencyProvider(
		members,
		input.execution,
		input.now,
		input.modality,
	);
	let apiKey: string | undefined;
	try {
		const secret = await getOrgSecret(
			input.db,
			input.organizationId,
			member.credentialRef,
		);
		if (secret && input.masterKey)
			apiKey = await decryptSecret(
				input.masterKey,
				input.organizationId,
				secret.encryptedValue,
			);
	} catch {
		// No secret value or decryption error enters the user-facing failure.
	}
	if (!apiKey?.trim() || /[\r\n]/.test(apiKey))
		throw new DataResidencyError(
			"EU_PROVIDER_CREDENTIAL_REQUIRED",
			`An administrator must add ${member.credentialRef} to this organization's encrypted secrets: the API key for the verified regional EU provider at ${member.execution.providerOrigin}. No model request was sent.`,
		);
	return { policy, member, apiKey };
}
