import { tracing } from "@tedix/worker-kit/tracing";
import type { VerifySignedHumanMcpGrantInput } from "@tedix/api-contract/schemas/mcp-grant";
import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import type { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import {
	registeredResourceScopes,
	type HumanMcpGrantDecision,
	type ProviderGrantFacts,
} from "./mcp-grant";

/** Shared by all parallel provider reads, including their retry delays. */
export const PROVIDER_BUDGET_MS = 2_000;
/**
 * Each provider read ran once, until the deadline, so one stalled request cost
 * the whole check: 1.3% of grant checks answered `provider_timeout` at exactly
 * two seconds while the median read takes 130 ms (p95 330 ms). Send another
 * copy of a read still outstanding after 700 ms; every copy may answer until
 * the deadline (see `descopeFetch`). The reads have no side effects.
 */
const PROVIDER_ATTEMPT = { timeoutMs: 700, minAttemptMs: 500 } as const;

type ProviderPhase = "registered_scopes" | "client" | "user" | "consent";

/** Which provider reads failed and how long each read took, content-free. */
export interface ProviderReadFailure {
	phases: ProviderPhase[];
	phaseMs: Partial<Record<ProviderPhase, number>>;
	pastDeadline: boolean;
}

type ProviderFactsResult =
	| { facts: ProviderGrantFacts }
	| {
			denied: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"];
			/**
			 * The provider gave no usable answer (a read failed or it returned an
			 * error), as opposed to an answer that refuses this grant.
			 */
			unreachable?: true;
			failure?: ProviderReadFailure;
	  };

type ProviderUserFacts = Pick<
	ProviderGrantFacts,
	"liveTenants" | "platformAdmin"
>;

export function providerUserFacts(user: {
	roleNames?: string[];
	userTenants?: Array<{ tenantId: string }>;
}): ProviderUserFacts {
	return {
		liveTenants: new Set(
			(user.userTenants ?? []).map((tenant) => tenant.tenantId),
		),
		platformAdmin: user.roleNames?.includes("platform-admin") === true,
	};
}

/** The user's live role and tenants alone, for a request that may not reuse them. */
export async function loadProviderUser(
	env: CloudflareEnv,
	descopeUserId: string,
	deadline: number,
): Promise<{ facts: ProviderUserFacts } | { denied: "provider_unavailable" }> {
	try {
		const user = await getManagementClient(
			{
				DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
				DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
			},
			{ deadline, idempotent: true, ...PROVIDER_ATTEMPT },
		).management.user.loadByUserId(descopeUserId);
		if (!user.ok || !user.data) return { denied: "provider_unavailable" };
		return { facts: providerUserFacts(user.data) };
	} catch {
		return { denied: "provider_unavailable" };
	}
}

/** Ask the provider every question for one consent, in the existing denial order. */
export async function loadProviderFacts(
	db: DbClient,
	env: CloudflareEnv,
	input: VerifySignedHumanMcpGrantInput,
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>,
	mark: (stage: string) => void,
	deadline: number,
	resourceOwner?: { resourceUrl: string; resourceUrlOwners: number },
): Promise<ProviderFactsResult> {
	let failure: ProviderReadFailure | undefined;
	const deny = (
		reason: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"],
	): ProviderFactsResult => ({
		denied: reason,
		...(failure ? { failure } : {}),
	});
	const unreachable = (): ProviderFactsResult => ({
		denied: "provider_unavailable",
		unreachable: true,
		...(failure ? { failure } : {}),
	});
	const phaseMs: ProviderReadFailure["phaseMs"] = {};
	try {
		const management = getManagementClient(
			{
				DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
				DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
			},
			{ deadline, idempotent: true, ...PROVIDER_ATTEMPT },
		);
		// Registration and live grant reads are independent. Await all outcomes
		// together, then retain the existing scope-first denial precedence.
		const [scopeResult, clientResult, userResult, consentResult] =
			await tracing.enterSpan(
				"tedix.api.mcp_grant.provider_reads",
				async (span) => {
					const started = Date.now();
					const measure = async <T>(
						phase: ProviderPhase,
						read: () => Promise<T>,
					): Promise<T> => {
						const start = Date.now();
						try {
							return await read();
						} finally {
							// Fixed phase names and durations only: no identity or grant data.
							phaseMs[phase] = Date.now() - start;
							span.setAttribute(`tedix.mcp_grant.${phase}_ms`, phaseMs[phase]);
						}
					};
					try {
						return await Promise.allSettled([
							measure("registered_scopes", () =>
								registeredResourceScopes(
									db,
									env,
									resource,
									input.mcpServerId,
									undefined,
									deadline,
									resourceOwner,
									PROVIDER_ATTEMPT,
								),
							),
							measure("client", () =>
								searchDescopeMcpServerClients(
									env,
									{
										mcpServerId: input.mcpServerId,
										clientId: input.clientId,
									},
									{ deadline, ...PROVIDER_ATTEMPT },
								),
							),
							measure("user", () =>
								management.management.user.loadByUserId(input.descopeUserId),
							),
							measure("consent", () =>
								management.management.inboundApplication.searchConsents({
									userId: input.descopeUserId,
									consentId: input.consentId,
								}),
							),
						]);
					} finally {
						span.setAttribute(
							"tedix.mcp_grant.provider_reads_ms",
							Date.now() - started,
						);
					}
				},
			);
		mark("provider");
		const failed = (
			[
				["registered_scopes", scopeResult],
				["client", clientResult],
				["user", userResult],
				["consent", consentResult],
			] as const
		)
			.filter(([, result]) => result.status === "rejected")
			.map(([phase]) => phase);
		// The caller logs it, with whether the grant was refused or served.
		if (failed.length > 0)
			failure = {
				phases: failed,
				phaseMs,
				pastDeadline: Date.now() >= deadline,
			};
		if (scopeResult.status === "rejected") return unreachable();
		const supported = scopeResult.value;
		if (!supported || input.tokenScopes.some((scope) => !supported.has(scope)))
			return deny("scope_missing");
		if (clientResult.status === "rejected") return unreachable();
		const registered = clientResult.value.filter(
			(client) =>
				client.mcpServerId === input.mcpServerId &&
				(client.clientId ?? client.client_id) === input.clientId &&
				client.id &&
				client.status === "verified",
		);
		if (registered.length !== 1) return deny("client_not_registered");
		if (userResult.status === "rejected" || consentResult.status === "rejected")
			return unreachable();
		const appId = registered[0]!.id;
		const user = userResult.value;
		const consents = consentResult.value;
		if (!user.ok || !consents.ok) return unreachable();
		if (!user.data || !Array.isArray(consents.data))
			return deny("provider_unavailable");
		if (
			input.tokenScopes.includes("platform:admin") &&
			!user.data.roleNames?.includes("platform-admin")
		)
			return deny("scope_missing");
		const exactConsents = consents.data.filter(
			(record) => record.id === input.consentId,
		);
		if (exactConsents.length > 1) return deny("provider_unavailable");
		const consent = exactConsents[0];
		if (
			consent &&
			(consent.appId !== appId || consent.userId !== input.descopeUserId)
		)
			return deny("selection_mismatch");
		if (consent && !Array.isArray(consent.scopes))
			return deny("provider_unavailable");
		const consentScopes = consent ? new Set(consent.scopes) : null;
		if (
			consentScopes &&
			!input.tokenScopes.every((scope) => consentScopes.has(scope))
		) {
			return deny("scope_missing");
		}
		return {
			facts: {
				supportedScopes: supported,
				appId,
				consentScopes,
				...providerUserFacts(user.data),
			},
		};
	} catch {
		return unreachable();
	}
}
