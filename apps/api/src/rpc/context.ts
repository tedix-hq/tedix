/**
 * The request context, split out of `./orpc` so the kernel Durable Objects can
 * build one without paying for the auth stack.
 *
 * `orpc.ts` authenticates, so it statically imports `@tedix/auth/jwt`, which
 * pulls `jose` (185 modules), `@descope/node-sdk`, `cross-fetch`, `node-fetch`,
 * `whatwg-url` and `tr46`. That is fine on the request path, which loads lazily
 * behind the thin `src/index.ts`. It is NOT fine for `KernelDOv4` /
 * `KernelVoiceDO`: the runtime needs real exported classes at startup, so every
 * static import they reach is EVALUATED on each cold isolate — and apps/api
 * runs ~0.9 req/s, so isolates evict constantly and a large share of requests
 * pay that cost (cpu p50 2,200-2,800ms in low-traffic windows vs 10-17ms warm).
 *
 * `createContext` never needed any of it — a scoped client and the request, that
 * is all. Keeping it here also keeps it SYNCHRONOUS, which matters: the DO's
 * `turnContext()` is a sync method used in expression position at 11 call
 * sites, so making it async would ripple through the whole class.
 *
 * Keep this module dependency-free. Anything added here is paid by every cold
 * start; auth, routers and workflow code belong in `./orpc` or behind a lazy
 * import (see `src/kernel/kernel-lazy.ts`).
 *
 * `orpc.ts` re-exports both symbols, so existing call sites are unaffected.
 */

import {
	exports as workerExports,
	waitUntil as workerWaitUntil,
} from "cloudflare:workers";
import { identityRoutingDirectoryWriter } from "../placed-relay";
import {
	configureIdentityRoutingCache,
	identityRoutingCacheConfigured,
} from "@tedix/db/identity-routing-cache";
import { postgresDeletionLedger } from "@tedix/db/core-store/deletion-ledger";
import { coreDb } from "@tedix/db/core-store/scope";
import { configureApiLogArchive } from "../services/api-log-archive";
import { getServiceBindingPrincipal } from "../service-principal";

// Type-only: erased at compile time, so it costs the eager graph nothing.
import type { ApiKeyPurpose } from "@tedix/api-contract/schemas/organization-api-keys";
import type { JWTPayload } from "@tedix/auth/types";
import type { createDbClient } from "@tedix/db/client";

/** Canonical request-auth discriminator after edge authentication succeeds. */
export type ApiAuthType =
	| "user"
	| "m2m"
	| "apikey"
	| "tedi"
	| "service-binding";

/**
 * Base context available to all procedures
 * Includes Cloudflare bindings and request metadata
 */
export interface BaseContext {
	tediConsoleWorkspaceIds?: string[];
	/** Cloudflare Worker environment bindings */
	env: CloudflareEnv;
	/** Database client (created lazily) */
	db: ReturnType<typeof createDbClient>;
	/** Set from matched contract metadata before the first database access. */
	dbReadOnly?: boolean;
	/** The matched procedure's dotted path, set by the HTTP handlers; never from input. */
	procedurePath?: string;
	/** Set in-process only after the shared workspace resource checks, never from input or headers. */
	workspaceConnectionRead?: {
		actor: import("@tedix/api-contract/schemas/workspace-connection-read").WorkspaceConnectionActor;
		toolRowId: string;
	};
	/** `Server-Timing` entries a procedure adds, e.g. `app-runtime;dur=812`. */
	serverTiming?: string[];
	/**
	 * Authenticated user (Descope JWT payload)
	 * Present when authenticated via Descope SSO (Tedix OS and user-facing endpoints)
	 */
	user?: JWTPayload;
	/** Trusted workspace-store source for an automatic app draft decision. */
	workspaceAgentTurnId?: string;
	/** The tedi a person asked in that chat, when it was not the workspace agent. */
	workspaceAgentTediId?: string;
	/** A reviewed chat request can propose a team rule but cannot sign it off. */
	workspaceRuleApprovalId?: string;
	/** Set by the private workspace settings dispatcher for an approved default-model choice. */
	workspaceNewChatModelApprovalId?: string;
	/** Source workspace pinned by the internal workspace file action. */
	workspaceFileSourceId?: string;
	/** Set only after an exact saved human factory approval is verified server-side. */
	factoryOperatorApproval?: { requestId: string; userId: string };
	/** Set only by the owner/admin schedule handler after checking the destination. */
	skillReportDelivery?: {
		skillId: string;
		delivery:
			| import("@tedix/api-contract/schemas/os-workspace-schedules").AuthorizedSkillReportDelivery
			| null;
	};
	/** Stable Tedix user id resolved from the external identity mapping. */
	userId?: string;
	/** Active membership kind read during this request's JWT authentication. */
	userMembershipKind?: "human" | "external_agent" | "browser_agent";
	/** Active sender verified from a workspace tedi's signed Work request. */
	workspaceWorkViewerRole?: string;
	/** Live policy row fetched in the same batch as this request's identity. */
	agentReviewProject?: {
		id: string;
		project: import("@tedix/db/schema/projects").Project | undefined;
	};
	/** Set in-process when a Deck read already loaded this organization's policy. */
	delegatedApprovals?: {
		organizationId: string;
		policy:
			| import("@tedix/api-contract/schemas/delegated-approvals").DelegatedApprovalsPolicy
			| null;
	};
	/** Browser-login agent identity resolved from the current organization membership. */
	browserAgentSeat?: import("@tedix/api-contract/schemas/browser-agent-seat").BrowserAgentSeat;
	/** Bounded external-provider API scopes; absent on the default Descope path. */
	oidcScopes?: string[];
	/** Organization ID resolved from Descope tenant id */
	organizationId?: string;
	/** Membership loaded by authentication, bound to this organization and subject. */
	organizationMembership?: {
		organizationId: string;
		subject: string;
		status: string | null;
		role: string;
		id?: string;
		userId?: string | null;
		/** The person's first sign-in subject; can differ from the authenticated one. */
		descopeUserId?: string | null;
		kind?: "human" | "external_agent" | "browser_agent";
		customPermissions?:
			| import("@tedix/api-contract/schemas/user-settings").OrganizationPermission[]
			| null;
		/** When the member last used Tedix, where the membership read included it. */
		lastActiveAt?: string | null;
	};
	/** The identity read timed out, so an earlier request's answer stands in. */
	identityIsRemembered?: boolean;
	/** User role within the organization */
	userRole?: string;
	/** Gateway-verified approver, restricted to this exact tool dispatch. */
	approvedToolUserId?: string;
	/**
	 * Additive permission grants stored on this member's row, on top of what
	 * `userRole` implies (`organization_members.custom_permissions`).
	 *
	 * Loaded from the SAME member row that resolves `userRole`, so it costs no
	 * extra read. Additive only — an override can never remove authority a role
	 * grants — and bounded by `TENANT_GRANTABLE_PERMISSIONS`, so it can never
	 * carry `platform:admin`. Valid under a cross-tenant override for the same
	 * reason `userRole` is: both come from the resolved-org membership, not from
	 * token claims.
	 */
	userPermissionOverrides?: readonly string[];
	/**
	 * True when this request's org context came from a cross-tenant override
	 * (`X-Tedix-Tenant-Id` addressing a tenant other than the token's own `dct`).
	 * The token's `roles`/`permissions` claims are scoped to `dct`, so they are
	 * NOT valid here: authorization must rely solely on the resolved-org
	 * membership role (`userRole`). `assertUserPermissions` ignores token claims
	 * when this is set. Org context is only granted when an active
	 * membership in the resolved org was found.
	 */
	crossTenantOverrideActive?: boolean;
	/**
	 * Authentication type for audit logging
	 * - "user": User JWT authentication
	 * - "m2m": Machine-to-machine JWT authentication
	 * - "apikey": API key authentication
	 * - "tedi": Tedi access key authentication
	 * - "service-binding": Authenticated Worker service binding
	 */
	authType?: ApiAuthType;
	/** Set by named service ingress, never by request headers. */
	serviceBindingPrincipal?: "mcp-edge";
	/** Tedi ID when authenticated via tedi access key */
	tediId?: string;
	/** Descope user ID when authenticated via tedi access key (V2 identity) */
	descopeUserId?: string;
	/** Explicit scopes carried by a direct tedi JWT. */
	tediScopes?: string[];
	/** Delegated MCP-edge authorization for one concrete tool execution. */
	serviceBindingAuthorization?: {
		source: "mcp-tool";
		toolId: string;
	};
	/**
	 * Descope user id of the human whose OAuth session drove a gateway
	 * service-binding call (95dff537). Provenance for admission records, not
	 * an authority grant — deliberately separate from `user`.
	 */
	gatewayEndUserId?: string;
	/** Gateway-verified non-tedi execution identity on a service-binding call. */
	externalAgentPrincipalId?: string;
	externalAgentSessionId?: string;
	externalAgentClientRecordId?: string;
	/**
	 * Owner-host Agent-Session the MCP edge attached to a forwarded human user
	 * call (Code Mode `agentSessionId`). Set only after `withAuth` resolved it as
	 * an active `owner_user` session of this exact user and organization; Work
	 * admission re-validates it before attributing anything to it.
	 */
	ownerHostSessionId?: string;
	/**
	 * Service account authentication (M2M tokens)
	 * Used for machine-to-machine communication (e.g., MCP -> API internal calls)
	 * Present when authenticated via service binding
	 */
	serviceAccount?: {
		/** Service client identifier (e.g., "mcp-service", "workflow-runner") */
		clientId: string;
		/** Stable Tedix service principal when this provider subject is mapped. */
		canonicalPrincipalId?: string;
		/** Optional scope for permission boundaries (e.g., "apps:read", "tools:write") */
		scope?: string;
	};
	/**
	 * API key authentication
	 * Used for organization-scoped programmatic access (future: public API, integrations)
	 * Present when authenticated via API key (X-API-Key header)
	 */
	apiKey?: {
		/** API key ID */
		id: string;
		/** Organization ID owning this key */
		organizationId: string;
		/** Human-readable key name */
		name: string;
		purpose?: ApiKeyPurpose;
		/** Optional permission scopes (e.g., ["apps:read", "analytics:read"]) */
		scopes?: string[];
	};

	/** Request headers */
	headers: Headers;
	/** Request URL */
	url: URL;
	/** Rate limiter binding */
	rateLimiter: RateLimit;
	/** Schedule background work that outlives the response */
	waitUntil?: (promise: Promise<unknown>) => void;
}
/**
 * Create context from Cloudflare Worker request
 */
export function createContext(
	request: Request,
	env: CloudflareEnv,
	waitUntil?: (promise: Promise<unknown>) => void,
): BaseContext {
	const context: BaseContext = {
		env,
		get db() {
			const db = coreDb(env);
			// Runner policy already uses Postgres. Read its caller's identity there
			// too: a KV hit can otherwise wait on the deletion ledger.
			if (
				env.IDENTITY_ROUTING_KV &&
				context.procedurePath !== "dispatcherHealth.getRunnerPolicy" &&
				!identityRoutingCacheConfigured(db)
			) {
				const directory = workerExports.PlacedJobRunner;
				configureIdentityRoutingCache(
					db,
					env.IDENTITY_ROUTING_KV,
					// Every fence refresh needs the ledger's primary, including after the first read.
					postgresDeletionLedger(db),
					waitUntil ?? workerWaitUntil,
					directory && identityRoutingDirectoryWriter(directory, env),
				);
			}
			configureApiLogArchive(db, env);
			return db;
		},
		serverTiming: [],
		headers: request.headers,
		serviceBindingPrincipal: getServiceBindingPrincipal(request),
		url: new URL(request.url),
		rateLimiter: env.API_RATE_LIMITER,
		waitUntil,
	};
	return context;
}
