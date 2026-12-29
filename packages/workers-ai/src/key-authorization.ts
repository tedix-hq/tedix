import type { ProviderExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import {
	type ProviderBeforeDispatch,
	assertProviderDispatchReady,
} from "./gateway-transport";
import type {
	WorkersAiTransportEnv,
	WorkersAiTransportResult,
} from "./transport-types";

/** What {@link WorkersAiClient.authorize} is told about the call it gates. */
export interface WorkersAiAuthorizeInput {
	/** Original request cancellation; authorizers must check after their own awaits. */
	signal?: AbortSignal;
	/** Exact provider route, shared with typed Jev calls so admission stays canonical. */
	execution: Readonly<ProviderExecutionIdentity>;
	/** The resolved Workers AI model id. */
	model: string;
	/** Exact serialized inference payload for sizing. */
	body: string;
	/** The caller-supplied, already-normalized attribution for this call. */
	attribution?: Record<string, string>;
}

/**
 * The organization's own Cloudflare key, handed out by admission for one call.
 * Such a call goes to the organization's account directly (it cannot pass
 * through Tedix's AI Gateway) and its usage is reported after it.
 */
export interface WorkersAiOwnKey {
	/** The own-account execution identity admission recorded. */
	execution: Readonly<ProviderExecutionIdentity>;
	executionId: string;
	organizationId: string;
	/** Puts the organization's API token on the request. */
	applyCredential: (headers: Headers) => void;
}

/** Private authorization belongs to one request; only attribution reaches the wire. */
export interface WorkersAiAuthorization {
	attribution?: Record<string, string>;
	beforeDispatch?: ProviderBeforeDispatch;
	signal?: AbortSignal;
	ownKey?: WorkersAiOwnKey;
	/** Bound to this admission so concurrent calls report against their own holds. */
	reportEndedCall?: (usage: WorkersAiTransportResult["usage"]) => Promise<void>;
	observeRouterResponse?: (response: Response) => Response;
	/** The credits held pay for no more output than this; lower the limit to it. */
	maxOutputTokens?: number;
}

/** Authorize one inference before it leaves the Worker. No attribution-only return. */
export type WorkersAiAuthorize = (
	input: WorkersAiAuthorizeInput,
) => Promise<WorkersAiAuthorization>;

/** Compose request-local authority with the client's existing synchronous wire guard. */
export function authorizedProviderDispatch(
	clientGuard: ProviderBeforeDispatch | undefined,
	authorization: WorkersAiAuthorization,
	requestSignal?: AbortSignal,
): { beforeDispatch: ProviderBeforeDispatch; signal?: AbortSignal } {
	const ownGuard = authorization.beforeDispatch;
	const signals = [requestSignal, authorization.signal].filter(
		(signal): signal is AbortSignal => signal !== undefined,
	);
	const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
	return {
		signal,
		beforeDispatch: () => {
			assertProviderDispatchReady(clientGuard);
			assertProviderDispatchReady(ownGuard);
			// Either guard may abort; this is the final check before the real send.
			signal?.throwIfAborted();
		},
	};
}

/**
 * Everything a Workers AI call needs beyond the request itself. `authorize` is
 * required on purpose; see the seam note in `transport.ts`.
 */
export interface WorkersAiClient {
	env: WorkersAiTransportEnv;
	authorize: WorkersAiAuthorize;
	/** Optional for non-DO clients; supplied authority is checked at every actual wire send. */
	beforeDispatch?: ProviderBeforeDispatch;
	/**
	 * Settings > Providers has the organization's own Workers AI key for this
	 * model. Such a call needs no Tedix Workers AI route (`AI` binding or AI
	 * Gateway) on this deployment: it is proposed on `AI_GATEWAY_ACCOUNT_ID`,
	 * admission moves it to the key's account, and a call admission leaves on
	 * Tedix's account stops before it is sent. Admission still decides the
	 * payer; this only lets the call reach it.
	 */
	ownKeyFromProviders?: boolean;
	/**
	 * Reports the tokens of a call that ran on the organization's own key, so
	 * its spend is recorded. A failure here never fails the call.
	 */
	recordOwnKeyUsage?: (input: {
		organizationId: string;
		executionId: string;
		usage: WorkersAiTransportResult["usage"];
		callDurationMs: number;
	}) => Promise<void>;
}
