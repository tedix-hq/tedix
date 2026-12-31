import { withBearerToken } from "@tedix/api-client/adapters";
import {
	LOCAL_CONFIRMATION_HEADER,
	LOCAL_DEMO_TOKEN,
} from "@tedix/auth/local-demo";
import {
	getApiClient,
	createLink,
	createORPCClient,
	type RouterContractClient,
} from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import { OS_WORKSPACE_INSPECTION_HEADER } from "@tedix/api-contract/schemas/os-workspace-inspections";
import { SAMPLE_SHARE_SESSION_HEADER } from "@/shared/sample-share-session";
import { resolveOsTenant } from "@/shared/os-tenant";
import { withWebMcpInvocationHeader } from "@/lib/webmcp/attribution";

declare const __LOCAL_DEMO_ENABLED__: boolean;

/**
 * On a provisioned tenant host the SPA talks same-origin through the OS
 * worker's `/api/*` proxy (cookies flow, no CORS, EventSource holds), and
 * `apps/api` re-derives the organization from the forwarded credentials —
 * the hostname selects nothing. The zero-account local lane keeps the direct
 * API origin because the Vite dev server has no worker in front of it.
 */
const tenant = resolveOsTenant(window.location.hostname);
/**
 * Zero-account local lane: on a local host in dev the SPA talks to its own
 * origin's `/api`, which the Vite dev middleware answers from contract-
 * validated fixtures — no Cloudflare account, no Descope tenant, no live
 * credentials. `VITE_LIVE_API=1` opts a local dev session back into the real
 * API origin.
 */
const useLocalFixtures =
	tenant.kind === "local" &&
	import.meta.env.DEV &&
	import.meta.env.VITE_LIVE_API !== "1";
export const OS_USES_FIXTURES = useLocalFixtures;
const useLocalDemo = tenant.kind === "local" && __LOCAL_DEMO_ENABLED__;
export const OS_API_URL =
	tenant.kind !== "local"
		? `${window.location.origin}${window.location.pathname.startsWith("/cli/login") ? "/cli/api" : "/api"}`
		: useLocalFixtures || useLocalDemo
			? `${window.location.origin}/api`
			: __API_URL__;

/** A route must surface an actionable failure instead of holding a skeleton forever. */
export const OS_API_REQUEST_TIMEOUT_MS = 15_000;
/** Chat mutations are idempotent and persist-first, but may cross a cold OS
 * proxy and API isolate before the API's bounded acknowledgement is emitted.
 * The API answers a turn inline for up to 25s (KERNEL_TURN_SOFT_DEADLINE_MS)
 * before falling back to a queued ack, so this must stay well above that. */
export const OS_CHAT_MUTATION_TIMEOUT_MS = 45_000;
/** Run-event reads may include a 10s server long-poll plus connection and
 * serialization overhead. Keep that protocol wait distinct from ordinary UI reads. */
export const OS_CHAT_READ_TIMEOUT_MS = 30_000;
/** The first page of a Work list with readiness first checks readiness for
 * up to 500 accepted Work Items. That can pass 15s in a large organization,
 * and an agent's read adds its gateway calls on top. */
export const OS_WORK_LIST_READ_TIMEOUT_MS = 30_000;
/** Direct MCP reads perform connection verification, live tool discovery, and
 * one bounded provider call in sequence. Keep their transport alive long
 * enough for the API to return its durable success or typed failure receipt. */
export const OS_DIRECT_READ_TIMEOUT_MS = 90_000;
/** The deprovision mutation only starts durable cleanup and returns its receipt.
 * Allow cold API startup without holding the browser for the provider cleanup. */
export const OS_SITE_DEPROVISION_TIMEOUT_MS = 30_000;

/**
 * Same-origin product clients stamp `X-Tedix-Webmcp-Invocation` on requests
 * issued while a native WebMCP tool execute is in flight (see
 * `@/lib/webmcp/attribution`): pure telemetry metadata read per request, no
 * authority. The `/api` proxy's trust-header hygiene forwards it — it is
 * deliberately outside the stripped internal-trust set.
 */
const osProductHeaders = withWebMcpInvocationHeader(
	// Browser credentials remain HttpOnly and travel through same-origin
	// cookies. The zero-account lane intentionally sends no bearer either.
	withBearerToken(() => ""),
);

async function osHeaders() {
	const headers = await osProductHeaders();
	if (!useLocalFixtures) return headers;
	const [, route, id] = window.location.pathname.split("/");
	if (route !== "s" || !id) return headers;
	const { isShareLinkId, readShareLinkSession } =
		await import("@/lib/share-link-session");
	if (!isShareLinkId(id)) return headers;
	// A standalone sample share must never inherit the fixture owner's access.
	return {
		...headers,
		[SAMPLE_SHARE_SESSION_HEADER]: readShareLinkSession(id) ?? "unverified",
	};
}

export const osApi: RouterContractClient<ApiContract> =
	getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
		getHeaders: osHeaders,
		// The local fixtures and the launcher's sign-in calls answer one by one.
		// `openItem` is already the combined answer for a file or app link, and
		// the page shows nothing before it arrives. The unread count belongs to
		// the frame around the page, so the page never waits for it.
		batchReads:
			tenant.kind === "tenant" || (useLocalDemo && !useLocalFixtures)
				? {
						alone: [
							"osWorkspaces/workspaces/openItem",
							"workspaceUnread/summary",
						],
					}
				: undefined,
	});

/** Keep cancellation attached after the server sends the stream headers. */
const osStreamApi = getApiClient<ApiContract>(OS_API_URL, {
	credentials: "include",
	getHeaders: osProductHeaders,
});
export const osSupervisorStream = osStreamApi.dispatcherHealth.watchSupervisor;
export const osWorkspaceEventStream = osStreamApi.osCollaborators.watchEvents;

// oRPC unwraps Function.prototype.call on recursive clients. Pin this leaf
// explicitly so the app call targets the procedure, not its parent namespace.
export const osAppRuntimeCall = createORPCClient<
	RouterContractClient<ApiContract>["osAppRuntime"]["call"]
>(
	createLink({
		url: `${OS_API_URL}/rpc`,
		credentials: "include",
		timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
		getHeaders: osProductHeaders,
	}),
	{ path: ["osAppRuntime", "call"] },
);

export const osDirectReadApi: RouterContractClient<ApiContract> =
	getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_DIRECT_READ_TIMEOUT_MS,
		getHeaders: osProductHeaders,
	});

export const osSiteDeprovisionApi: RouterContractClient<ApiContract> =
	getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_SITE_DEPROVISION_TIMEOUT_MS,
		getHeaders: osProductHeaders,
	});

export const osChatMutationApi: RouterContractClient<ApiContract> =
	getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_CHAT_MUTATION_TIMEOUT_MS,
		getHeaders: osProductHeaders,
	});

export const osChatReadApi: RouterContractClient<ApiContract> =
	getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_CHAT_READ_TIMEOUT_MS,
		getHeaders: osProductHeaders,
	});

export const osWorkListReadApi: RouterContractClient<ApiContract> =
	getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_WORK_LIST_READ_TIMEOUT_MS,
		getHeaders: osProductHeaders,
	});

/**
 * A client whose reads name the workspace an organization admin is
 * inspecting. The API still requires their recorded inspection, and opens
 * only a few reads with it; every write is judged as if it were absent.
 */
export function createOsInspectionApi(
	workspaceId: string,
): RouterContractClient<ApiContract> {
	return getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
		getHeaders: async () => ({
			...(await osProductHeaders()),
			[OS_WORKSPACE_INSPECTION_HEADER]: workspaceId,
		}),
	});
}

/**
 * Create a short-lived bearer client for explicit step-up operations.
 * Ordinary product reads and writes must use the same-origin `osApi` singleton
 * above.
 *
 * In Cloud this client goes DIRECTLY to the API origin (`__API_URL__`), not through
 * the same-origin `/api` proxy: the OS worker strips Authorization on the
 * proxy path, and the stepped-up session JWT — the only token carrying
 * `su: true` — must reach the API intact. `*.os.tedix.dev` origins are
 * CORS-allowed by apps/api (apps/api/src/lib/cors-origins.ts).
 *
 * The caller passed an authoritative per-request token. Never replace it
 * with a possibly stale/duplicate cookie credential: construct per call,
 * use only from step-up consumers.
 */
export function getAuthenticatedOsApi(
	token: string,
): RouterContractClient<ApiContract> {
	// The local Worker supplies the owner identity. Only the confirmed
	// mutation gets the header, never the shared client or a Cloud request.
	if (useLocalDemo && token === LOCAL_DEMO_TOKEN) {
		return getApiClient<ApiContract>(OS_API_URL, {
			timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
			getHeaders: async () => ({
				...(await osProductHeaders()),
				[LOCAL_CONFIRMATION_HEADER]: "true",
			}),
		});
	}
	return getApiClient<ApiContract>(__API_URL__, {
		timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
		getHeaders: withBearerToken(() => token),
	});
}

/**
 * Bootstrap the first organization with the JWT emitted by the central
 * Descope flow before the tenantless user can receive a product session.
 */
export function prepareFirstOsOrganization(sessionJwt?: string) {
	if (!sessionJwt) return osApi.organizations.getMyOrganization({});
	const bootstrapApi = getApiClient<ApiContract>(OS_API_URL, {
		credentials: "include",
		timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
		getHeaders: withBearerToken(() => sessionJwt),
	});
	return bootstrapApi.organizations.getMyOrganization({});
}

/**
 * The OS calls the OAuth consent page makes, authenticated by the Descope
 * session of the consent flow itself, so `tedix login` works without a prior
 * Tedix OS sign-in. The OS proxy accepts this bearer only on these launcher
 * paths. Cookies are omitted so an OS session for another account can never
 * stand in for the person giving consent.
 */
export function createInboundConsentApi(getSessionJwt: () => Promise<string>) {
	const consentApi = getApiClient<ApiContract>(OS_API_URL, {
		credentials: "omit",
		timeoutMs: OS_API_REQUEST_TIMEOUT_MS,
		getHeaders: async () => ({
			Authorization: `Bearer ${await getSessionJwt()}`,
		}),
	});
	return {
		listMyWorkspaces: consentApi.directory.listMyWorkspaces,
		stageMultiOrgMcpConsent: consentApi.organizations.stageMultiOrgMcpConsent,
		getMcpConsentOptions: consentApi.organizations.getMcpConsentOptions,
	};
}
