import {
	BILLING_FIGURES_PATH,
	PERSON_TERMINAL_HEADER,
} from "@tedix/api-contract/utils/billing-figure-tools";
import {
	withoutBillingFigures,
	withoutHomeRunCosts,
} from "@tedix/api-contract/utils/work-billing-figures";
import {
	publicWorkResponse,
	workResponseWithFigures,
} from "@tedix/api-contract/utils/work-billing-notes";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { runReadWithoutFigures } from "@tedix/api-contract/utils/run-billing-figures";
import { withoutQuotedReads } from "@tedix/api-contract/utils/withheld-billing";
import {
	hasPermission,
	isTenantGrantablePermission,
	roleImpliesPermission,
} from "@tedix/auth/rbac";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { isOAuthClientToken } from "@tedix/auth/jwt";
import { TEDIX_CLI_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import {
	extractJwtScopes,
	getTenantRoles,
	isPlatformPrincipal,
} from "@tedix/auth/types";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { BaseContext } from "./context";
import { base, createError, createReasonedError, ErrorCodes } from "./orpc";
import { resolveTedixRbacRoleFromDescopeRoles } from "./descope-rbac-role";

/**
 * Scope guard middleware (per-procedure).
 *
 * oRPC's "meta.requiredScope" wiring is currently unreliable with our implementer
 * types (see Known Issues: middleware type inference). Use explicit middleware
 * until we can migrate to per-procedure meta cleanly.
 */
export function createScopeMiddleware(requiredScope: string) {
	return base.middleware(async ({ context, next }) => {
		assertMachineScope(context, requiredScope);
		return next({ context });
	});
}

export function hasRequiredScope(
	context: Pick<
		BaseContext,
		| "apiKey"
		| "authType"
		| "serviceAccount"
		| "serviceBindingAuthorization"
		| "tediScopes"
		| "oidcScopes"
	>,
	requiredScope: string,
): boolean {
	if (context.authType === "service-binding") {
		// A Cloudflare service binding authenticates the transport, not the
		// procedure. The trusted upstream must explicitly delegate the machine
		// capability in X-Tedix-Tedi-Scopes; external ingress cannot forge that
		// header because worker-kit strips internal trust markers before proxying.
		return (
			context.serviceBindingAuthorization?.source === "mcp-tool" ||
			hasScope(context.tediScopes ?? [], requiredScope)
		);
	}

	if (context.authType === "user") {
		return (
			context.oidcScopes === undefined ||
			context.oidcScopes.includes(requiredScope)
		);
	}

	if (context.authType === "apikey") {
		const scopes = context.apiKey?.scopes ?? [];
		return hasScope(scopes, requiredScope);
	}

	if (context.authType === "m2m") {
		const scopes =
			context.serviceAccount?.scope?.split(/\s+/).filter(Boolean) ?? [];
		return hasScope(scopes, requiredScope);
	}

	if (context.authType === "tedi") {
		// Direct tedi JWTs are intentionally exact-scope only. Platform-wide
		// authority belongs behind Descope AIH/FGA assignments at the MCP edge,
		// which reaches API through trusted service bindings.
		return context.tediScopes?.includes(requiredScope) === true;
	}

	return false;
}

/**
 * Raw provider credentials stay behind a narrower boundary than ordinary
 * service-binding RPC. Platform principals may resolve them directly. A
 * connected tool may resolve one only when the trusted MCP edge forwards all
 * three parts of the grant: one bounded tool execution, a verified actor, and
 * the connected-app read scope established at the MCP edge.
 */
export function hasConnectionCredentialResolutionAuthority(
	context: Pick<
		BaseContext,
		| "apiKey"
		| "authType"
		| "externalAgentPrincipalId"
		| "gatewayEndUserId"
		| "headers"
		| "serviceAccount"
		| "tediId"
		| "tediScopes"
		| "user"
	>,
): boolean {
	if (isPlatformPrincipal(context)) return true;
	if (context.authType !== "service-binding") return false;

	const toolId = context.headers.get("X-Tedix-Mcp-Tool-Id");
	if (!toolId || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(toolId)) {
		return false;
	}
	const hasVerifiedActor = Boolean(
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.gatewayEndUserId,
	);
	return (
		hasVerifiedActor && hasScope(context.tediScopes ?? [], "connections.read")
	);
}

export const withConnectionCredentialResolutionAuthority = base.middleware(
	async ({ context, next }) => {
		if (!hasConnectionCredentialResolutionAuthority(context)) {
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"credential_authority_missing",
				"Connection credential resolution requires platform authority or a verified MCP tool actor with 'connections.read' or 'connections.execute'",
			);
		}
		return next({ context });
	},
);

/**
 * Permission guard middleware (per-procedure).
 *
 * Checks that the authenticated user has the required Descope permission(s).
 * Service bindings, M2M tokens, API keys, and tedi JWTs bypass user RBAC checks.
 * API keys, M2M tokens, and direct tedi JWTs still rely on per-procedure scope
 * middleware where the route declares one.
 *
 * @example
 * ```typescript
 * export const router = os.router({
 *   create: os.create
 *     .use(withAuth)
 *     .use(withPermission("apps:create"))
 *     .handler(async ({ context }) => { ... })
 * });
 * ```
 */
export function withPermission(...permissions: Permission[]) {
	return base.middleware(async ({ context, next }) => {
		// Service bindings, M2M, API keys, and tedi JWTs use scope guards
		// instead of Descope user RBAC permission checks.
		if (
			context.authType === "service-binding" ||
			context.authType === "m2m" ||
			context.authType === "apikey" ||
			context.authType === "tedi"
		) {
			return next({ context });
		}

		assertUserPermissions(context, permissions);
		return next({ context });
	});
}

/** A chat or a tedi: its conversations and runs can be opened by others. */
function isChatOrTedi(context: BaseContext): boolean {
	return Boolean(
		context.tediId || context.workspaceAgentTurnId || context.browserAgentSeat,
	);
}

/** Any agent: a chat, a tedi, or a coding agent with its own session. */
function isAgent(context: BaseContext): boolean {
	return Boolean(
		isChatOrTedi(context) ||
		context.externalAgentSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentClientRecordId ||
		context.ownerHostSessionId ||
		context.userMembershipKind === "external_agent",
	);
}

/**
 * A person running `tedix usage` in their own terminal. The gateway stamps the
 * header only on the reads behind that command, for a person's CLI sign-in.
 */
function isPersonAtTerminal(context: BaseContext): boolean {
	return (
		context.authType === "user" &&
		context.serviceBindingPrincipal === "mcp-edge" &&
		context.headers.get(PERSON_TERMINAL_HEADER) === "1" &&
		(context.user?.azp ?? context.user?.client_id) === TEDIX_CLI_OAUTH_CLIENT_ID
	);
}

/**
 * Whether what this caller reads can end up in an answer other people open.
 * That is every agent: chats and tedis, connected coding agents, and anything
 * that reads through MCP on a person's behalf. None may receive billing
 * figures, whatever scope the agent or the person holds. That leaves a person
 * signed in to Tedix OS, and one running `tedix usage` themselves.
 */
export function answersCanBeShared(context: BaseContext): boolean {
	return (
		isAgent(context) ||
		(Boolean(context.headers?.has("X-Tedix-Mcp-Tool-Id")) &&
			!isPersonAtTerminal(context))
	);
}

function assertBillingFiguresStayPrivate(context: BaseContext): void {
	if (!answersCanBeShared(context)) return;
	throw createReasonedError(
		ErrorCodes.FORBIDDEN,
		"billing_figures_private",
		`Billing, usage and plan limit figures are not given to agents, because other people can read an agent's answers. Nothing was read. Give the person this link instead: ${BILLING_FIGURES_PATH}. It shows the figures to people with billing access.`,
	);
}

/** For billing reads behind a wider permission, such as invoices. */
export const withPrivateBillingFigures = base.middleware(
	async ({ context, next }) => {
		assertBillingFiguresStayPrivate(context);
		return next({ context });
	},
);

/**
 * For the two answers a runner routes on: its policy and its picked route. A
 * runner signs in like a connected coding agent, so both receive them. Chats,
 * tedis and people without billing access do not.
 */
export function withholdsRoutingFigures(context: BaseContext): boolean {
	return (
		isChatOrTedi(context) ||
		(context.authType === "user" &&
			!userHoldsPermission(context, "billing:read"))
	);
}

/**
 * For reads that carry billing figures next to other data: whether this caller
 * receives the figures. Only a signed-in person with billing access does, and
 * only on a membership read for this request: a remembered one can be older
 * than a change to their access.
 */
export function callerReceivesBillingFigures(context: BaseContext): boolean {
	return (
		context.authType === "user" &&
		!context.identityIsRemembered &&
		!answersCanBeShared(context) &&
		holdsBillingRead(context)
	);
}

/**
 * The same authority as AUTHZ.billingRead, except that a declared gateway tool
 * needs the billing grant itself, because the tool was admitted under a
 * different scope.
 */
function holdsBillingRead(context: BaseContext): boolean {
	if (context.authType === "service-binding")
		return hasScope(context.tediScopes ?? [], "billing:read");
	return (
		hasRequiredScope(context, "billing:read") &&
		(context.authType !== "user" ||
			userHoldsPermission(context, "billing:read"))
	);
}

const VERBATIM_READS = new Set([
	// The exact text an executor was admitted with; settlement compares it.
	"getAdmissionSpecification",
	// Usage > Budgets. It refuses callers without billing access itself.
	"listBudgetEnvelopes",
]);

/** Saved text without quoted billing answers, whoever saved it and however. */
const withoutSavedAnswers = (value: JsonValue) =>
	withoutQuotedReads(withoutQuotedAnswers(value));

export function projectWorkResponseForReader<T>(
	context: BaseContext,
	output: T,
): T {
	return callerReceivesBillingFigures(context)
		? workResponseWithFigures(output)
		: (publicWorkResponse(withoutQuotedAnswers(output as JsonValue)) as T);
}

/**
 * For Work and routing answers. A signed-in person with billing access gets
 * the amounts, in the fields that hold them. Everyone else, agents included,
 * gets one and the same answer without them: a task is stored as it is shown,
 * so an agent's task, an editor's copy and the settlement check agree. Notes
 * quote a figure to nobody. Run receipts stay whole for routing and settlement.
 */
export const withBillingFiguresPerReader = base.middleware(
	async ({ context, next, path }) => {
		const result = await next({ context });
		if (VERBATIM_READS.has(path.at(-1) ?? "")) return result;
		return {
			...result,
			output: projectWorkResponseForReader(context, result.output) as never,
		};
	},
);

/**
 * For Work requests, their card versions and answers. Their columns already
 * leave quoted answers out of every read; this also takes the figures out of
 * what a route adds, for everyone who does not receive them.
 */
export const withQuotedReadsWithheld = base.middleware(
	async ({ context, next }) => {
		const result = await next({ context });
		return callerReceivesBillingFigures(context)
			? result
			: {
					...result,
					output: withoutSavedAnswers(result.output as JsonValue) as never,
				};
	},
);

/**
 * For run files and run events, from whichever store they were read. A step
 * saves what a tool returned, and that can quote a Work note with a figure.
 * Tedix's own Workers get chat text as it was written, because they hand a
 * reply on to the person it is for.
 */
const withRunFigures = (live: boolean) =>
	base.middleware(async ({ context, next }) => {
		const result = await next({ context });
		if (callerReceivesBillingFigures(context)) return result;
		const internal =
			context.authType === "service-binding" &&
			!context.headers?.has("X-Tedix-Mcp-Tool-Id");
		return {
			...result,
			output: runReadWithoutFigures(result.output, live || internal) as never,
		};
	});

export const withRunFiguresWithheld = withRunFigures(false);

/** For the live run stream of a Home chat, which keeps chat text and approvals. */
export const withToolFiguresWithheld = withRunFigures(true);

/**
 * For the route a runner asked for. Its cost forecast decides whether the run
 * fits the budget, so a runner granted billing access gets it.
 */
export const withoutPrivateRoutingFigures = base.middleware(
	async ({ context, next }) => {
		const result = await next({ context });
		return !isChatOrTedi(context) && holdsBillingRead(context)
			? result
			: { ...result, output: withoutBillingFigures(result.output) };
	},
);

/**
 * Home runs without what they cost. Tedix's own Workers read run costs to stop
 * a goal at its budget, so a service call that names no agent keeps them.
 */
export const withoutPrivateHomeRunCosts = base.middleware(
	async ({ context, next }) => {
		const result = await next({ context });
		const internal =
			context.authType === "service-binding" &&
			!answersCanBeShared(context) &&
			!context.gatewayEndUserId &&
			!context.serviceBindingAuthorization;
		return internal
			? result
			: { ...result, output: withoutHomeRunCosts(result.output) };
	},
);

/**
 * Composite two-plane guard for the common case where one procedure declares
 * both its human RBAC permission and its machine capability scope.
 *
 * This is semantically identical to chaining `withPermission` followed by
 * `createScopeMiddleware`, but allocates one middleware closure instead of two
 * for every procedure in the Worker graph. Principal-shaped handlers can still
 * use the individual guards or verified handler-body authorization.
 *
 * A non-empty array requires EVERY listed permission; `{ anyOf: [...] }`
 * accepts ANY one of them — the shape least-privilege verbs use to keep a
 * broader administrative permission sufficient during role migrations.
 *
 * A role-free or resource-identity-bound human path must use the explicit
 * `{ handlerOwnedUserAuthorization: "..." }` shape. The rationale makes the
 * opt-out reviewable at the call site while the handler owns the subject,
 * resource, or role check. `null` and empty permission sets are deliberately
 * not part of the type: neither may silently turn the human branch into a
 * vacuous pass.
 *
 * A `billing:read` guard also refuses every agent (see
 * `answersCanBeShared`). Only a handler-owned read, such as the public price
 * list, stays open to them.
 *
 * `serviceBindingScope` names a narrower scope that a trusted service-binding
 * caller may hold instead of `requiredScope`. No other kind of caller can use
 * it, so an upstream Worker can be given one procedure family without the
 * whole capability.
 */
type NonEmptyPermissions = readonly [Permission, ...Permission[]];

type UserAuthorization =
	| Permission
	| NonEmptyPermissions
	| { readonly anyOf: NonEmptyPermissions }
	| { readonly handlerOwnedUserAuthorization: string };

export function withAuthorization(
	userAuthorization: UserAuthorization,
	requiredScope: string,
	serviceBindingScope?: string,
) {
	let allOf: readonly Permission[] = [];
	let anyOf: readonly Permission[] | null = null;
	let handlerOwnedUserAuthorization = false;
	if (typeof userAuthorization === "string") {
		allOf = [userAuthorization];
	} else if ("handlerOwnedUserAuthorization" in userAuthorization) {
		const rationale = userAuthorization.handlerOwnedUserAuthorization.trim();
		if (rationale.length < 12) {
			throw new Error(
				"Handler-owned user authorization requires a specific rationale",
			);
		}
		handlerOwnedUserAuthorization = true;
	} else if ("anyOf" in userAuthorization) {
		if (userAuthorization.anyOf.length === 0) {
			throw new Error("withAuthorization requires a non-empty anyOf set");
		}
		anyOf = userAuthorization.anyOf;
	} else {
		if (userAuthorization.length === 0) {
			throw new Error("withAuthorization requires a non-empty permission set");
		}
		allOf = userAuthorization;
	}
	const billingFigures =
		requiredScope === "billing:read" && !handlerOwnedUserAuthorization;
	return base.middleware(async ({ context, next }) => {
		if (billingFigures) assertBillingFiguresStayPrivate(context);
		if (context.authType === "user") {
			if (context.oidcScopes && !context.oidcScopes.includes(requiredScope))
				throw createReasonedError(
					ErrorCodes.FORBIDDEN,
					"oidc_scope_missing",
					"OIDC scope required",
				);
			if (handlerOwnedUserAuthorization) {
				return next({ context });
			}
			if (anyOf) {
				assertUserAnyPermission(context, anyOf);
			} else {
				assertUserPermissions(context, allOf);
			}
		} else if (
			!serviceBindingScope ||
			context.authType !== "service-binding" ||
			!hasRequiredScope(context, serviceBindingScope)
		) {
			assertMachineScope(context, requiredScope);
		}
		return next({ context });
	});
}

/** The same authority as AUTHZ.tedisRead, for optional links into Home execution reads. */
export function hasTedisReadAuthorization(context: BaseContext): boolean {
	try {
		if (context.authType === "user")
			assertUserPermissions(context, ["tedis:read"]);
		else assertMachineScope(context, "tedis:read");
		return true;
	} catch {
		return false;
	}
}

/** The same authority as AUTHZ.tedisWrite, for handlers that also delete Home conversations. */
export function hasTedisWriteAuthorization(context: BaseContext): boolean {
	try {
		if (context.authType === "user") {
			if (context.oidcScopes && !context.oidcScopes.includes("tedis:write"))
				return false;
			assertUserPermissions(context, ["tedis:update"]);
		} else assertMachineScope(context, "tedis:write");
		return true;
	} catch {
		return false;
	}
}

/** The same authority as tedis.create, for handlers that create a tedi as one step of a larger write. */
export function hasTedisCreateAuthorization(context: BaseContext): boolean {
	try {
		if (context.authType === "user") {
			if (context.oidcScopes && !context.oidcScopes.includes("apps:write"))
				return false;
			assertUserPermissions(context, ["tedis:create"]);
		} else assertMachineScope(context, "apps:write");
		return true;
	} catch {
		return false;
	}
}

/** Issuing a Sheet link attests to the same authority as editing a deck. */
export function assertOsAuthorAuthorization(context: BaseContext): void {
	if (context.authType === "user") {
		if (!hasRequiredScope(context, "apps:write"))
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"oidc_scope_missing",
				"OIDC scope required",
			);
		assertUserPermissions(context, ["os:author"]);
	} else assertMachineScope(context, "apps:write");
}

export function hasOsAuthorAuthorization(context: BaseContext): boolean {
	try {
		assertOsAuthorAuthorization(context);
		return true;
	} catch {
		return false;
	}
}

/** Handler-level parity with AUTHZ.osApprove for conversational approval entry points. */
export function assertOsApprovalAuthorization(context: BaseContext): void {
	if (context.authType === "user") {
		if (!hasRequiredScope(context, "mcp:memory.admin"))
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"oidc_scope_missing",
				"OIDC scope required",
			);
		assertUserPermissions(context, ["os:approve"]);
	} else {
		assertMachineScope(context, "mcp:memory.admin");
	}
}

/** Handler-level parity with Work Item read authorization (`tedis:read` / `mcp:work.read`). */
export function callerCanReadWorkItems(context: BaseContext): boolean {
	if (context.authType === "user") {
		return (
			userHoldsPermission(context, "tedis:read") &&
			hasRequiredScope(context, "mcp:work.read")
		);
	}
	return hasRequiredScope(context, "mcp:work.read");
}

function withPlatformAdminAuthorization() {
	return base.middleware(async ({ context, next }) => {
		if (context.authType === "user") {
			if (isPlatformPrincipal(context)) {
				return next({ context });
			}
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"platform_admin_required",
				"Insufficient permissions. Required: platform:admin",
			);
		}
		assertMachineScope(context, "platform:admin");
		return next({ context });
	});
}

/**
 * Exact API-key boundary for an irreversible machine workflow. Unlike ordinary
 * scope middleware, this deliberately rejects users, service bindings, M2M,
 * tedi identities, wildcard keys, and platform-admin keys.
 */
export function withExactApiKeyScope(requiredScope: string) {
	return base.middleware(async ({ context, next }) => {
		if (
			context.authType !== "apikey" ||
			!context.apiKey?.id ||
			!context.apiKey.scopes?.includes(requiredScope) ||
			context.apiKey.scopes.includes("*") ||
			context.apiKey.scopes.includes("platform:admin")
		) {
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"exact_key_scope_required",
				`Exact API-key scope required: ${requiredScope}`,
			);
		}
		return next({ context });
	});
}

/**
 * Interned common authorization pairs. Besides making call sites legible, this
 * keeps hundreds of repeated permission/scope string literals and middleware
 * allocations out of the Worker bundle.
 */
export const AUTHZ = {
	adaptersWrite: withAuthorization("integrations:manage", "adapters:write"),
	analyticsRead: withAuthorization("analytics:read", "analytics:read"),
	apiKeysAdmin: withAuthorization("api_keys:manage", "platform:admin"),
	appsCreate: withAuthorization("apps:create", "apps:write"),
	appsRead: withAuthorization("apps:read", "apps:read"),
	appsWrite: withAuthorization("apps:update", "apps:write"),
	billingRead: withAuthorization("billing:read", "billing:read"),
	catalogWrite: withAuthorization("apps:update", "catalog:manage"),
	delegationGovern: withAuthorization(
		"settings:manage",
		"earned-delegation:govern",
	),
	integrationAppsWrite: withAuthorization("integrations:manage", "apps:write"),
	memoryRead: withAuthorization("tedis:read", "mcp:memory.read"),
	memoryWrite: withAuthorization("tedis:update", "mcp:memory.write"),
	/** The handler decides which memory a member may change. */
	memoryReadersWrite: withAuthorization("tedis:read", "mcp:memory.write"),
	messagingRead: withAuthorization("tedis:read", "mcp:messaging.read"),
	objectiveRead: withAuthorization("tedis:read", "mcp:memory.read"),
	objectiveWrite: withAuthorization("tedis:update", "mcp:memory.write"),
	// Machine scopes stay on apps:read/apps:write except for approvals.
	// osApprove uses the approval domain's mcp:memory.admin because the
	// rules sweep invokes tediApprovals.resolve per match and MUST carry exactly
	// the resolve guard.
	osAdmin: withAuthorization("os:admin", "apps:write"),
	osApprove: withAuthorization("os:approve", "mcp:memory.admin"),
	osAuthor: withAuthorization("os:author", "apps:write"),
	osPublish: withAuthorization("os:publish", "apps:write"),
	osRead: withAuthorization("os:read", "apps:read"),
	osRun: withAuthorization("os:run", "apps:write"),
	homeUse: withAuthorization("os:run", "tedis:write"),
	platformAdmin: withPlatformAdminAuthorization(),
	secretsRead: withAuthorization("secrets:manage", "tools:read"),
	secretsWrite: withAuthorization("secrets:manage", "tools:write"),
	settingsRead: withAuthorization("settings:manage", "apps:read"),
	settingsWrite: withAuthorization("settings:manage", "apps:write"),
	tedisAppsRead: withAuthorization("tedis:read", "apps:read"),
	tedisAppsWrite: withAuthorization("tedis:update", "apps:write"),
	tedisRead: withAuthorization("tedis:read", "tedis:read"),
	tedisWrite: withAuthorization("tedis:update", "tedis:write"),
	toolsRead: withAuthorization("apps:read", "tools:read"),
	toolsWrite: withAuthorization("apps:update", "tools:write"),
} as const;

/**
 * The single predicate behind every user-plane authorization decision.
 *
 * Both assert helpers below and any read-only projection of the caller's
 * effective authority MUST go through this. When the projection re-derived the
 * rule itself it could disagree with the guard, and an operator surface that
 * says "you may" while the guard says "you may not" is worse than no surface.
 *
 * The live membership row (`userRole` plus `userPermissionOverrides`, loaded
 * by authenticateUserJwt from D1) is the bound on authority. Token claims are
 * consulted first, but once a live membership exists they can only add
 * member-tier permissions on top of it: a JWT minted before a demotion —
 * whether it still names the old built-in role or only carries a custom
 * role's admin-tier permissions — must not keep admin authority until it
 * expires. Without a live membership (a new user before bootstrap) the token
 * is the only source. Under a cross-tenant override the token's
 * `roles`/`permissions` claims are scoped to a DIFFERENT tenant (`dct`), so
 * they must not authorize anything here — trust only the resolved-org
 * membership role that authenticateUserJwt set (and only ever sets when a
 * real membership in the resolved org exists).
 */ export function userHoldsPermission(
	context: Pick<
		BaseContext,
		| "user"
		| "userRole"
		| "crossTenantOverrideActive"
		| "userPermissionOverrides"
		| "browserAgentSeat"
	>,
	permission: Permission,
): boolean {
	if (!context.user) return false;
	// A role change is effective on the next request even while the browser keeps
	// an older JWT: a token naming a different built-in role than the live row
	// is stale and its claims are ignored. A token with no conflicting built-in
	// role (Descope custom roles only) is bounded instead of ignored — it may
	// lift the live membership within the member tier, never above it, because
	// admin-tier authority after a demotion must come from the live role or an
	// override, not from a claim minted before the change.
	const liveMembership = Boolean(context.userRole);
	const tokenRole = resolveTedixRbacRoleFromDescopeRoles(
		getTenantRoles(context.user),
	);
	const tokenRoleIsCurrent =
		!liveMembership || !tokenRole || tokenRole === context.userRole;
	const tokenMayGrant =
		!context.browserAgentSeat &&
		!context.crossTenantOverrideActive &&
		tokenRoleIsCurrent &&
		(!liveMembership || roleImpliesPermission(["member"], permission));
	if (tokenMayGrant && hasPermission(context.user, permission)) {
		return true;
	}
	if (
		context.userRole &&
		roleImpliesPermission([context.userRole], permission)
	) {
		return true;
	}
	// Additive per-member grants. Bounded by `TENANT_GRANTABLE_PERMISSIONS` on
	// both write and read, so this can never be an escalation path to
	// `platform:admin`; `isPlatformPrincipal` is unaffected either way.
	return (
		!context.browserAgentSeat &&
		isTenantGrantablePermission(permission) &&
		context.userPermissionOverrides?.includes(permission) === true
	);
}

/**
 * A person signed in to Tedix itself: not an OAuth client, not an agent using
 * that person's sign-in, and not a call that arrived through the MCP gateway.
 */
function isProductSession(context: BaseContext): boolean {
	return (
		context.authType === "user" &&
		context.user !== undefined &&
		!context.tediId &&
		!context.externalAgentPrincipalId &&
		!context.ownerHostSessionId &&
		!context.browserAgentSeat &&
		!context.serviceBindingPrincipal &&
		!isOAuthClientToken(context.user) &&
		extractJwtScopes(context.user).length === 0
	);
}

/** The person acting in Tedix OS, for decisions an agent may not make for them. */
export function isPersonInTedix(context: BaseContext): boolean {
	return isProductSession(context) && !isAgent(context);
}

/** That person, with a role read for this request, for an owner's or admin's decision. */
export function isPersonWithCurrentRole(context: BaseContext): boolean {
	return isPersonInTedix(context) && !context.identityIsRemembered;
}

/**
 * A person signed in to Tedix itself may use this organization's connections.
 * Product sessions carry tenant permissions, not OAuth scopes. An OAuth client,
 * an agent, or a token with any scopes stays bounded by its own grant.
 */
export function isProductSessionWithConnectionAccess(
	context: BaseContext,
	organizationId: string,
): boolean {
	return (
		isProductSession(context) &&
		context.organizationId === organizationId &&
		userHoldsPermission(context, "integrations:manage")
	);
}

/** What a person reads when their role is not enough. The slug is for whoever fixes it. */
function roleRefusal(permission: string): string {
	return `Your role in this organization does not allow this. Ask an owner or admin to do it, or to change your role. (Permission: ${permission})`;
}

function assertUserPermissions(
	context: BaseContext,
	permissions: readonly Permission[],
): void {
	if (!context.user) {
		throw createError(ErrorCodes.UNAUTHORIZED, "Authentication required");
	}

	const missing = permissions.filter(
		(permission) => !userHoldsPermission(context, permission),
	);
	if (missing.length > 0) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"permission_missing",
			roleRefusal(missing.join(", ")),
		);
	}
}

/**
 * ANY-of variant of {@link assertUserPermissions} for `{ anyOf }` guards. It
 * applies the same cross-tenant trust rule: under an override the token's
 * `roles`/`permissions` claims belong to a different tenant, so only the
 * resolved-org membership role may satisfy a permission.
 */
function assertUserAnyPermission(
	context: BaseContext,
	permissions: readonly Permission[],
): void {
	if (!context.user) {
		throw createError(ErrorCodes.UNAUTHORIZED, "Authentication required");
	}

	const satisfied = permissions.some((permission) =>
		userHoldsPermission(context, permission),
	);
	if (!satisfied) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"permission_missing",
			roleRefusal(permissions.join(" or ")),
		);
	}
}

function assertMachineScope(context: BaseContext, requiredScope: string): void {
	if (hasRequiredScope(context, requiredScope)) return;

	if (
		context.authType === "apikey" ||
		context.authType === "m2m" ||
		context.authType === "user"
	) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"scope_missing",
			`Scope '${requiredScope}' required`,
		);
	}
	if (context.authType === "tedi") {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"tedi_scope_missing",
			`Direct tedi JWT scope '${requiredScope}' required`,
		);
	}
	if (context.authType === "service-binding") {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"service_binding_scope_missing",
			`Delegated service-binding scope '${requiredScope}' required`,
		);
	}
	throw createError(ErrorCodes.UNAUTHORIZED, "Authentication required");
}
