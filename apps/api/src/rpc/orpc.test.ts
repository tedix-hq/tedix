import { COMMON_ERROR_STATUSES } from "@orpc/client";
import { call, os, ValidationError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { TokenValidationError } from "@tedix/auth/jwt-errors";
import { extractJwtScopes, isPlatformPrincipal } from "@tedix/auth/types";
import * as coreScope from "@tedix/db/core-store/scope";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import * as z from "zod";
import { enteredSpans } from "../../test/stubs/cloudflare-workers";
import type { BaseContext } from "./orpc";
import {
	AUTHZ,
	createScopeMiddleware,
	hasConnectionCredentialResolutionAuthority,
	withConnectionCredentialResolutionAuthority,
	hasRequiredScope,
	userHoldsPermission,
	withAuthorization,
	withExactApiKeyScope,
	withPermission,
} from "./orpc-authorization";
import {
	authorizeOsShareRecipient,
	authorizeOsOutputExportRecipient,
} from "./os-share-authorization";
import {
	createError,
	createUnavailableError,
	createReasonedError,
	ErrorCodes,
	logProcedureCall,
	skipOutputValidation,
} from "./orpc";
import { resolveMcpServiceBindingAuthorization } from "./gateway-identity-headers";
import { withAuth } from "./orpc-forwarded-identity";

const shareAuthMocks = vi.hoisted(() => ({
	getWorkspaceResource: vi.fn(),
	resolveAvailability: vi.fn(),
	resolveUserTenantIdentityContext: vi.fn(),
	resolvePrincipalIdentity: vi.fn(),
}));

const jwtMocks = vi.hoisted(() => ({ validateToken: vi.fn() }));

const personalAuthMocks = vi.hoisted(() => ({
	getPersonalOrganization: vi.fn(),
	getMemberByUserId: vi.fn(),
	getMemberByCanonicalUserId: vi.fn(),
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getPersonalOrganization: personalAuthMocks.getPersonalOrganization,
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: personalAuthMocks.getMemberByUserId,
	getMemberByCanonicalUserId: personalAuthMocks.getMemberByCanonicalUserId,
}));

vi.mock("@tedix/auth/jwt", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tedix/auth/jwt")>();
	return {
		...actual,
		validateToken: jwtMocks.validateToken.mockImplementation(
			actual.validateToken,
		),
	};
});

vi.mock("@tedix/db/queries/principal-identities", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@tedix/db/queries/principal-identities")
		>();
	return {
		...actual,
		resolveUserTenantIdentityContext:
			shareAuthMocks.resolveUserTenantIdentityContext,
		resolvePrincipalIdentity:
			shareAuthMocks.resolvePrincipalIdentity.mockImplementation(
				actual.resolvePrincipalIdentity,
			),
	};
});

vi.mock(
	"@tedix/db/queries/os-workspaces/resources",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/os-workspaces/resources")
		>()),
		getOsWorkspaceResourceCopy: shareAuthMocks.getWorkspaceResource,
	}),
);

vi.mock(
	"../services/os-workspace-resource-availability",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../services/os-workspace-resource-availability")
		>()),
		resolveWorkspaceResourceAvailability: shareAuthMocks.resolveAvailability,
	}),
);

describe("OS share recipient authorization", () => {
	const source = {
		workspaceResourceId: "00000000-0000-4000-8000-000000000001",
		workspaceId: "00000000-0000-4000-8000-000000000002",
		providerId: "github",
		resourceType: "repository",
		providerResourceId: "tedix-hq/tedix",
		connectionScope: "tenant" as const,
		requiredScopes: ["repo:read"],
		operations: ["read"],
	};
	const envelope = { version: 1 as const, sources: [source] };
	const resource = {
		status: "active" as const,
		connectionScope: source.connectionScope,
		providerId: source.providerId,
		resourceType: source.resourceType,
		providerResourceId: source.providerResourceId,
		requiredScopes: JSON.stringify(source.requiredScopes),
	};

	const env = {
		CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: "local-development-disabled",
		TEDIX_LOCAL_DEMO_ENABLED: "true",
	} as CloudflareEnv;
	const request = new Request("http://localhost/os-shared/open", {
		method: "POST",
		headers: { Authorization: "Bearer tedix-local-demo" },
	});
	const member = {
		organizationId: "org-1",
		canonicalUserId: "user-1",
		memberRole: "owner",
		memberPermissionOverrides: [],
	};

	beforeEach(() => {
		const client = vi
			.spyOn(coreScope, "coreDb")
			.mockReturnValue({} as BaseContext["db"]);
		shareAuthMocks.getWorkspaceResource.mockReset().mockResolvedValue(resource);
		shareAuthMocks.resolveAvailability.mockReset().mockResolvedValue({
			status: "available",
			reason: null,
			checkedAt: "2026-09-22T10:00:00.000Z",
		});
		shareAuthMocks.resolveUserTenantIdentityContext
			.mockReset()
			.mockResolvedValue(member);
		return () => client.mockRestore();
	});

	const share = { organizationId: "org-1", role: "use" } as const;
	const derivedShare = {
		...share,
		role: "viewer",
		accessEnvelope: envelope,
	} as const;
	const authorizeDerivedShare = () =>
		authorizeOsShareRecipient(request, env, derivedShare);

	it("denies a share to an unauthenticated or other-tenant caller", async () => {
		await expect(
			authorizeOsShareRecipient(new Request(request.url), env, share),
		).resolves.toBe(false);
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).not.toHaveBeenCalled();
		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValueOnce({
			...member,
			organizationId: "org-2",
		});
		await expect(authorizeDerivedShare()).resolves.toBe(false);
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).toHaveBeenCalledOnce();
		expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();
	});

	it("opens an ordinary share without source checks and a derived share with available sources", async () => {
		await expect(authorizeOsShareRecipient(request, env, share)).resolves.toBe(
			true,
		);
		expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();
		await expect(authorizeDerivedShare()).resolves.toBe(true);
		expect(shareAuthMocks.resolveAvailability).toHaveBeenCalledOnce();
	});

	it("denies inactive members on both share and output-export paths", async () => {
		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValue({
			...member,
			memberIsActive: false,
			memberRole: null,
		});
		await expect(authorizeOsShareRecipient(request, env, share)).resolves.toBe(
			false,
		);
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).toHaveBeenCalledOnce();
		await expect(
			authorizeOsOutputExportRecipient(request, env, {
				organizationId: "org-1",
				accessEnvelope: envelope,
			}),
		).resolves.toBe(false);
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).toHaveBeenCalledTimes(2);
		expect(shareAuthMocks.getWorkspaceResource).not.toHaveBeenCalled();
	});

	it.each([
		["missing", undefined],
		["removed", { ...resource, status: "removed" as const }],
		["provider mismatch", { ...resource, providerResourceId: "other/repo" }],
		["narrowed scopes", { ...resource, requiredScopes: "[]" }],
	])("fails closed for a %s live source", async (_label, liveResource) => {
		shareAuthMocks.getWorkspaceResource.mockResolvedValue(liveResource);
		await expect(authorizeDerivedShare()).resolves.toBe(false);
		expect(shareAuthMocks.getWorkspaceResource).toHaveBeenCalledOnce();
		expect(shareAuthMocks.resolveAvailability).not.toHaveBeenCalled();
	});

	it("fails closed when the provider cannot verify an otherwise matching source", async () => {
		shareAuthMocks.resolveAvailability.mockResolvedValue({
			status: "check_failed",
		});
		await expect(authorizeDerivedShare()).resolves.toBe(false);
		expect(shareAuthMocks.resolveAvailability).toHaveBeenCalledOnce();
	});
});

const forbidden = { code: "FORBIDDEN" };
const ok = () => "ok";
const testProcedure = os.$context<BaseContext>();
const runProcedure =
	(procedure: Parameters<typeof call>[0]) => (context: Partial<BaseContext>) =>
		call(procedure, undefined, { context: context as BaseContext });
const withTestAuth = testProcedure.use(withAuth);
const authenticatedContext = withTestAuth.handler(({ context }) => context);
const authenticateContext = (context: BaseContext) =>
	call(authenticatedContext, undefined, { context });

it("returns a generic 401 and logs the procedure and safe reasons for rejected credentials", async () => {
	const request = new Request("https://api/rpc/run?private=private-query", {
		method: "POST",
		headers: {
			Authorization: "Bearer invalid-token",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ json: {} }),
	});
	const context = {
		url: new URL(request.url),
		env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "P2fictional" },
		headers: request.headers,
		db: {},
	} as unknown as BaseContext;
	const handler = new RPCHandler({ run: withTestAuth.handler(ok) });
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await jwtMocks.validateToken.withImplementation(
			async () => {
				throw new TokenValidationError(
					"private validation message",
					"TOKEN_EXPIRED",
					new TypeError("private cause message"),
				);
			},
			async () => {
				const { response } = await handler.handle(request, {
					prefix: "/rpc",
					context,
				});
				expect(response?.status).toBe(401);
				expect((await response?.json()).json).toEqual({
					defined: false,
					code: "UNAUTHORIZED",
					message: "Authentication failed: No valid credentials provided",
				});
			},
		);
		expect(warn).toHaveBeenCalledWith({
			message: "[Auth] All auth strategies failed",
			event: "tedix.api.auth_rejected",
			procedure: "run",
			strategies: {
				userJwt: "token_expired",
				m2mJwt: "token_expired",
				tediJwt: "token_expired",
				apiKey: "missing_credential",
			},
		});
	} finally {
		warn.mockRestore();
	}
});

it("answers busy, not signed out, when the signing keys could not be read", async () => {
	const request = new Request("https://api/rpc/run", {
		method: "POST",
		headers: {
			Authorization: "Bearer unjudged-token",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ json: {} }),
	});
	const context = {
		url: new URL(request.url),
		env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "P2fictional" },
		headers: request.headers,
		db: {},
	} as unknown as BaseContext;
	const handler = new RPCHandler({ run: withTestAuth.handler(ok) });
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await jwtMocks.validateToken.withImplementation(
			async () => {
				throw new TokenValidationError("keys", "KEYS_UNAVAILABLE");
			},
			async () => {
				const { response } = await handler.handle(request, {
					prefix: "/rpc",
					context,
				});
				expect(response?.status).toBe(503);
			},
		);
	} finally {
		warn.mockRestore();
	}
});

it("returns 401 for a burst of credential-free requests without auth warnings", async () => {
	const handler = new RPCHandler({ run: withTestAuth.handler(ok) });
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const statuses = await Promise.all(
			Array.from({ length: 5 }, async () => {
				const request = new Request("https://api/rpc/run", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Cookie: "unrelated=value",
					},
					body: JSON.stringify({ json: {} }),
				});
				const { response } = await handler.handle(request, {
					prefix: "/rpc",
					context: {
						url: new URL(request.url),
						headers: request.headers,
						env: { ENVIRONMENT: "production" },
						db: {},
					} as unknown as BaseContext,
				});
				return response?.status;
			}),
		);
		expect(statuses).toEqual([401, 401, 401, 401, 401]);
		expect(warn).not.toHaveBeenCalled();
	} finally {
		warn.mockRestore();
	}
});

describe("API key lookup failures", () => {
	const lookupOutage = (procedure: string) => ({
		path: ["tedis", procedure],
		context: {
			url: new URL(`https://api/rpc/tedis/${procedure}`),
			env: { ENVIRONMENT: "production" },
			headers: new Headers({ "X-API-Key": "sk_live_provider" }),
			db: {
				query: {
					apiKeys: {
						findFirst: async () => {
							throw new Error("D1_ERROR: Network connection lost.");
						},
					},
				},
			},
		} as unknown as BaseContext,
	});

	it("reports embedded providers disabled, without running the handler, when the API-key lookup fails", async () => {
		const handler = vi.fn(async () => ({ enabled: true }));
		await expect(
			call(
				withTestAuth.handler(handler),
				undefined,
				lookupOutage("getEmbeddedProviderAvailability"),
			),
		).resolves.toEqual({ enabled: false, unavailable: true });
		expect(handler).not.toHaveBeenCalled();
	});

	it("does not turn another route's API-key lookup outage into a non-retryable error", async () => {
		await expect(
			call(withTestAuth.handler(ok), undefined, lookupOutage("getStatus")),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});

const userIssuer = "https://auth.tedix.dev/P2fictional";

function jwt(payload: Record<string, unknown>) {
	return `e30.${btoa(JSON.stringify(payload))}.signature`;
}

function forwardedUserContext(
	claims: Record<string, unknown>,
	db: unknown = {},
) {
	return {
		url: new URL("https://api/rpc/user/getMine"),
		env: { ENVIRONMENT: "production", DESCOPE_PROJECT_ID: "P2fictional" },
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-user",
			"X-Forwarded-Authorization": "Bearer " + jwt(claims),
		}),
		serviceBindingPrincipal: "mcp-edge",
		db,
	} as unknown as BaseContext;
}

describe("forwarded MCP authentication failures", () => {
	const handler = vi.fn(async () => "ok");
	const guarded = withTestAuth.handler(handler);
	const run = (context: BaseContext) => call(guarded, undefined, { context });
	afterEach(() => {
		vi.restoreAllMocks();
		handler.mockClear();
	});
	function context(
		payload: Record<string, unknown>,
		failure = new Error("must not query"),
	) {
		const ctx = forwardedUserContext(payload, {
			select: () => {
				throw failure;
			},
		});
		ctx.headers.set("X-Tedix-Org-Id", "org_tedix");
		return ctx;
	}

	function localContext() {
		const ctx = context(
			{},
			createError(ErrorCodes.FORBIDDEN, "Identity lookup denied"),
		);
		Object.assign(ctx.env, {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: "local-development-disabled",
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		});
		ctx.headers.set("X-Forwarded-Authorization", "Bearer tedix-local-demo");
		ctx.headers.set("X-Tedix-Mcp-Caller-Scopes", "mcp:apps.read");
		return ctx;
	}

	it("does not skip identity authorization for the local demo credential", async () => {
		const ctx = localContext();
		await expect(run(ctx)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Identity lookup denied",
		});
		expect(ctx.user).toMatchObject({
			sub: "local-demo-owner",
			scopes: ["mcp:apps.read"],
		});
		expect(handler).not.toHaveBeenCalled();
	});

	it.each([
		{ env: { ENVIRONMENT: "production" } },
		{ env: { DESCOPE_PROJECT_ID: "real-project" } },
		{ env: { TEDIX_LOCAL_DEMO_ENABLED: "false" } },
		{ token: "wrong-demo-token" },
	])(
		"rejects local credentials outside their allowed configuration: %j",
		async ({ env, token }) => {
			const ctx = localContext();
			Object.assign(ctx.env, env);
			if (token)
				ctx.headers.set("X-Forwarded-Authorization", "Bearer " + token);
			await expect(run(ctx)).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
		},
	);

	it("reports dependency failures as unavailable without exposing SQL or admitting the request", async () => {
		const failure = new Error(
			"Failed query: select secret from organizations; params: private",
		);
		const ctx = context(
			{
				sub: "user-1",
				iss: "https://api.descope.com/project",
				exp: 4_000_000_000,
			},
			failure,
		);
		ctx.url = new URL("https://api/rpc/skills/mineCandidates");
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(run(ctx)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Forwarded MCP identity resolution is temporarily unavailable",
			cause: failure,
		});
		expect(handler).not.toHaveBeenCalled();
		expect(
			JSON.stringify([...info.mock.calls, ...errorLog.mock.calls]),
		).not.toContain("private");
	});

	it("rejects an expired forwarded token before querying the database", async () => {
		await expect(
			run(context({ sub: "user-1", iss: userIssuer, exp: 1 })),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			message: expect.stringContaining("expired"),
		});
	});

	it("refuses the forwarded-user headers from any other internal caller", async () => {
		const ctx = context({ sub: "U-victim", exp: 4_000_000_000 });
		delete ctx.serviceBindingPrincipal;
		await expect(run(ctx)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message:
				"A forwarded user identity is accepted only from the MCP gateway",
		});
		expect(handler).not.toHaveBeenCalled();
		expect(ctx.user).toBeUndefined();
	});
});

describe("forwarded MCP agentic-app user identity", () => {
	afterEach(async () => {
		const actual = await vi.importActual<
			typeof import("@tedix/db/queries/principal-identities")
		>("@tedix/db/queries/principal-identities");
		shareAuthMocks.resolvePrincipalIdentity
			.mockClear()
			.mockImplementation(actual.resolvePrincipalIdentity);
		personalAuthMocks.getMemberByUserId.mockReset();
	});
	const agenticIssuer =
		"https://api.descope.com/v1/apps/agentic/P2fictional/RSapp1";

	const principal = { sub: "U2fictionaluser", exp: 4_000_000_000 };

	async function resolve(
		claims: Record<string, unknown>,
		edgeScopes?: string,
		trustedBinding = true,
	) {
		shareAuthMocks.resolvePrincipalIdentity.mockImplementation(
			async (_db, identity: { issuer: string; subject: string }, options) =>
				identity.issuer === userIssuer &&
				identity.subject === principal.sub &&
				options?.principalType === "user"
					? { principalId: "canonical-user" }
					: undefined,
		);
		const context = forwardedUserContext({
			...principal,
			iss: agenticIssuer,
			email: "ada@example.test",
			client_id: "cimd-client",
			...claims,
		});
		if (edgeScopes !== undefined)
			context.headers.set("X-Tedix-Mcp-Caller-Scopes", edgeScopes);
		if (!trustedBinding) context.headers.delete("X-Service-Binding");
		return authenticateContext(context);
	}

	const organizationId = "00000000-0000-4000-8000-000000000001";
	function sheetWriter(missing?: "organization" | "membership") {
		shareAuthMocks.resolvePrincipalIdentity.mockResolvedValue({
			principalId: "canonical-user",
		});
		personalAuthMocks.getMemberByUserId.mockImplementation(
			async (_db, org, user) =>
				missing !== "membership" &&
				org === organizationId &&
				user === principal.sub
					? {
							organizationId,
							descopeUserId: principal.sub,
							userId: "canonical-user",
							kind: "human",
							status: "active",
							role: "owner",
						}
					: undefined,
		);
		const org = { id: organizationId, descopeTenantId: "org_fictional" };
		const findFirst = async () =>
			missing === "organization" ? undefined : org;
		const context = forwardedUserContext(
			{ ...principal, iss: userIssuer, email: "ada@example.test" },
			{ query: { organizations: { findFirst } } },
		);
		context.url = new URL("https://api/rpc/osWorkspaces/outputs/setSheetRange");
		context.headers.set("X-Tedix-Org-Id", organizationId);
		return authenticateContext(context);
	}

	it.each(["organization", "membership"] as const)(
		"denies a forwarded sheet writer without the %s",
		async (missing) => {
			await expect(sheetWriter(missing)).rejects.toMatchObject(forbidden);
		},
	);

	it("binds forwarded sheet writers to their tenant without granting platform access", async () => {
		const context = await sheetWriter();
		expect(context).toMatchObject({
			organizationId,
			userRole: "owner",
			user: { dct: "org_fictional" },
		});
		expect(isPlatformPrincipal(context)).toBe(false);
		const headers = new Headers(context.headers);
		headers.set("X-Forwarded-Authorization", "Bearer invalid");
		await expect(
			authenticateContext({ ...context, headers }),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	it.each([
		[
			"from another Descope project",
			{ iss: "https://api.descope.com/v1/apps/agentic/P2other/RSapp1" },
		],
		["delegated to an agent", { act: { sub: "TPAagent" } }],
	])("does not bind a token %s to a human user", async (_label, claims) => {
		expect((await resolve(claims)).userId).toBeUndefined();
	});

	it.each([
		{ scp: "mcp:work.read platform:admin" },
		{ scopes: ["mcp:work.read", "platform:admin"] },
		{
			scope: "mcp:work.read platform:admin",
			scp: "connections.admin",
			scopes: ["mcp:settings.admin"],
		},
	])(
		"does not lose the canonical user or let JWT scope claims exceed the consent ceiling: %j",
		async (claims) => {
			const context = await resolve(
				claims,
				"mcp:work.read connections.execute",
			);
			expect(context.userId).toBe("canonical-user");
			expect(context.authType).toBe("user");
			expect(extractJwtScopes(context.user!)).toEqual(["mcp:work.read"]);
			expect(isPlatformPrincipal(context)).toBe(false);
		},
	);

	it.each([
		{ ceiling: "", scopes: [] },
		{ ceiling: undefined, scopes: ["mcp:work.read"] },
	])(
		"does not treat an empty consent ceiling as absent: %j",
		async ({ ceiling, scopes }) => {
			const context = await resolve({ scope: "mcp:work.read" }, ceiling);
			expect(extractJwtScopes(context.user!)).toEqual(scopes);
		},
	);

	it("does not authenticate a public caller from MCP forwarding headers", async () => {
		await expect(
			resolve({ scope: "mcp:work.read" }, "platform:admin", false),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(shareAuthMocks.resolvePrincipalIdentity).not.toHaveBeenCalled();
	});

	it.each([
		[
			"an AIH client-credentials token",
			{ sub: "TPAclient1", email: undefined },
		],
		["a tedi token", { entityType: "tedi", tediId: "tedi-1" }],
		["a token without a subject", { sub: undefined }],
	])("rejects %s as a forwarded user", async (_label, claims) => {
		await expect(resolve(claims)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			message: "Forwarded MCP user token is not a user token",
		});
		expect(shareAuthMocks.resolvePrincipalIdentity).not.toHaveBeenCalled();
	});
});

describe("public user-session authentication", () => {
	afterEach(async () => {
		const actual =
			await vi.importActual<typeof import("@tedix/auth/jwt")>(
				"@tedix/auth/jwt",
			);
		jwtMocks.validateToken.mockReset().mockImplementation(actual.validateToken);
		shareAuthMocks.resolveUserTenantIdentityContext.mockReset();
		personalAuthMocks.getMemberByCanonicalUserId.mockReset();
	});

	function authenticate(
		claims: Record<string, unknown> = {},
		{
			token = "header.payload.sig",
			memberIsActive = true as boolean | null,
		} = {},
	) {
		jwtMocks.validateToken.mockResolvedValue({
			iss: userIssuer,
			sub: "U2fictionaluser",
			email: "ada@example.test",
			dct: "org_fictional",
			exp: 4_000_000_000,
			...claims,
		});
		shareAuthMocks.resolveUserTenantIdentityContext.mockResolvedValue({
			organizationId: "org-1",
			canonicalUserId: "canonical-user",
			memberId: "member-1",
			memberUserId: "canonical-user",
			memberDescopeUserId: "U2fictionaluser",
			memberIsActive,
			memberRole: memberIsActive ? "owner" : null,
			memberPermissionOverrides: [],
		});
		personalAuthMocks.getMemberByCanonicalUserId.mockResolvedValue(
			memberIsActive === null
				? undefined
				: {
						userId: "canonical-user",
						kind: "human",
						status: memberIsActive ? "active" : "deactivated",
						role: "owner",
					},
		);
		const context = {
			url: new URL("https://api/rpc/organizations/listMine"),
			env: {
				ENVIRONMENT: "production",
				DB: {
					withSession: () => ({ prepare: vi.fn(), batch: vi.fn() }),
				},
				DESCOPE_PROJECT_ID: "P2fictional",
			},
			headers: new Headers({ Authorization: `Bearer ${token}` }),
			db: {},
		} as unknown as BaseContext;
		return authenticateContext(context);
	}

	it("does not bind a session to token claims instead of persisted membership", async () => {
		await expect(
			authenticate({ aud: "P2fictional", drn: "DS" }),
		).resolves.toMatchObject({
			authType: "user",
			organizationMembership: { id: "member-1", userId: "canonical-user" },
		});
		const bootstrap = await authenticate(
			{ roles: ["admin"] },
			{ memberIsActive: null },
		);
		expect(bootstrap.userRole).toBe("admin");
		expect(bootstrap.organizationMembership).toBeUndefined();
	});

	it("does not fail sign-in on one transient tenant identity read failure", async () => {
		const resolve = shareAuthMocks.resolveUserTenantIdentityContext;
		resolve.mockRejectedValueOnce(new Error("D1_ERROR: internal error"));
		await expect(authenticate()).resolves.toMatchObject({
			organizationId: "org-1",
		});
	});

	it.each(["deactivated", "invited", null])(
		"rejects a %s personal membership without a tenant claim",
		async (status) => {
			shareAuthMocks.resolvePrincipalIdentity.mockResolvedValueOnce({
				principalId: "canonical-user",
			});
			personalAuthMocks.getPersonalOrganization.mockResolvedValueOnce({
				id: "personal-org",
			});
			personalAuthMocks.getMemberByUserId.mockResolvedValueOnce({
				role: "admin",
				status,
				customPermissions: ["apps:delete"],
			});
			await expect(
				authenticate({
					dct: undefined,
					roles: ["admin"],
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("rejects an inactive member despite stale token admin claims and permits reactivation", async () => {
		const claims = {
			roles: ["admin"],
			permissions: ["settings:manage"],
		};
		await expect(
			authenticate(claims, { memberIsActive: false }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const context = await authenticate(claims);
		expect(context?.userRole).toBe("owner");
		expect(userHoldsPermission(context!, "settings:manage")).toBe(true);
	});

	it.each([
		[
			"an MCP OAuth token whose audience includes the project",
			{
				iss: "https://api.descope.com/v1/apps/agentic/P2fictional/RSconnect",
				aud: ["https://client.example/cimd.json", "P2fictional"],
				azp: "https://client.example/cimd.json",
			},
		],
		[
			"a token naming an OAuth client",
			{ iss: "https://auth.tedix.dev/P2fictional", client_id: "cimd-client" },
		],
		[
			"an OAuth token whose issuer the SDK rewrote",
			{ iss: "P2fictional" },
			jwt({
				iss: "https://api.descope.com/v1/apps/agentic/P2fictional/RSconnect",
				sub: "U2fictionaluser",
				exp: 4_000_000_000,
			}),
		],
	])("rejects %s", async (_label, claims, token?: string) => {
		await expect(authenticate(claims, { token })).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(
			shareAuthMocks.resolveUserTenantIdentityContext,
		).not.toHaveBeenCalled();
	});
});

const mcpToolHeader = (toolId: string) =>
	new Headers({ "X-Tedix-Mcp-Tool-Id": toolId });

describe("MCP service-binding authorization delegation", () => {
	const toolId = "create_os_output";
	const headers = mcpToolHeader(toolId);

	it.each([{ tediId: "tedi-1" }, { externalAgentPrincipalId: "principal-1" }])(
		"does not drop tool delegation for a verified machine principal: %j",
		(principal) => {
			expect(resolveMcpServiceBindingAuthorization(headers, principal)).toEqual(
				{ source: "mcp-tool", toolId },
			);
		},
	);

	it("rejects an unverified caller and an invalid tool id", () => {
		expect(resolveMcpServiceBindingAuthorization(headers, {})).toBeUndefined();
		expect(
			resolveMcpServiceBindingAuthorization(mcpToolHeader("../admin"), {
				externalAgentPrincipalId: "principal-1",
			}),
		).toBeUndefined();
	});
});

describe("connection credential resolution authority", () => {
	const granted: Partial<BaseContext> = {
		authType: "service-binding",
		gatewayEndUserId: "user-1",
		headers: mcpToolHeader("products.search"),
		tediScopes: ["connections.read"],
	};
	const resolve = runProcedure(
		testProcedure
			.use(createScopeMiddleware("connections.read"))
			.use(withConnectionCredentialResolutionAuthority)
			.handler(ok),
	);

	it.each(["connections.read", "connections.execute"])(
		"does not refuse credential resolution to a verified MCP human with %s",
		async (scope) => {
			await expect(resolve({ ...granted, tediScopes: [scope] })).resolves.toBe(
				"ok",
			);
		},
	);

	it.each([
		["missing actor", { gatewayEndUserId: undefined }],
		["missing scope", { tediScopes: [] }],
		["unbounded tool", { headers: mcpToolHeader("../admin") }],
		["direct user", { authType: "user", user: { sub: "user-1" } }],
	] satisfies [string, Partial<BaseContext>][])(
		"denies resolution with %s",
		async (_label, overrides) => {
			// Tool delegation can satisfy the outer scope guard, but it must not
			// replace the granular grant required by the credential guard.
			await expect(
				resolve({
					...granted,
					serviceBindingAuthorization: {
						source: "mcp-tool",
						toolId: "products.search",
					},
					...overrides,
				}),
			).rejects.toMatchObject({
				...forbidden,
				data: { reason: "credential_authority_missing" },
			});
		},
	);

	it("does not lock platform principals out of credential resolution", () => {
		expect(
			hasConnectionCredentialResolutionAuthority({
				...apiKeyContext("platform:admin"),
				headers: new Headers(),
			}),
		).toBe(true);
	});
});

it("refuses to open an ordinary external-agent session with the workload exchange marker", async () => {
	const context = {
		env: {},
		url: new URL("https://api/rpc/externalAgentIdentity/openSession"),
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-external-agent-workload-exchange",
		}),
	} as BaseContext;
	await expect(authenticateContext(context)).rejects.toMatchObject(forbidden);
});

describe("logProcedureCall", () => {
	const context = {
		env: { ENVIRONMENT: "production" },
	} as unknown as BaseContext;
	const fail = (path: string, error: unknown, input?: unknown) =>
		logProcedureCall({
			context,
			path: path.split("."),
			input,
			next: () => Promise.reject(error),
		});
	afterEach(() => vi.restoreAllMocks());

	it("does not record procedure results in trace spans", async () => {
		enteredSpans.length = 0;
		const next = async () => "private result";
		await expect(
			logProcedureCall({ context, path: ["apps", "list"], next }),
		).resolves.toBe("private result");
		expect(enteredSpans).not.toHaveLength(0);
		expect(JSON.stringify(enteredSpans)).not.toContain("private result");
	});

	it("records full Attention successes separately from narrow reads", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		for (const view of [undefined, "activity", "filing-count"]) {
			await logProcedureCall({
				context,
				path: ["workAgentSessions", "attention"],
				input: { view, workspaceId: "private-workspace" },
				next: async () => ({}),
			});
		}
		expect(log.mock.calls.map(([, event]) => event)).toEqual(
			["panel", "activity", "filing-count"].map((attentionView) =>
				expect.objectContaining({ attentionView, status: "ok", sampleRate: 1 }),
			),
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private-workspace");
	});

	it("caps flattened validation issues and omits nested messages and values", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const privateValue = "private-validation-value";
		const schema = z.object({
			items: z.union([
				z.array(z.uuid({ error: privateValue })),
				z.array(z.string().min(100)),
			]),
		});
		const { error } = schema.safeParse(
			{ items: Array.from({ length: 12 }, () => privateValue) },
			{ reportInput: true },
		);
		const cause = new ValidationError({ issues: error!.issues });
		await expect(
			fail(
				"apps.create",
				createError(ErrorCodes.BAD_REQUEST, "Invalid input", cause),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const { validationIssues } = warn.mock.calls[0]?.[1];
		expect(validationIssues).toHaveLength(10);
		expect(validationIssues).toContainEqual({
			path: "items[0].0",
			code: "invalid_format",
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain(privateValue);
	});

	it.each([
		["D1 read", new Error("D1_ERROR: Network connection lost")],
		[
			"uncoded Postgres disconnect",
			new Error("Connection terminated unexpectedly"),
		],
		[
			"Postgres SQLSTATE",
			Object.assign(new Error("Postgres error message omitted"), {
				code: "08006",
			}),
		],
	])(
		"classifies a %s outage as unavailable without exposing its query",
		async (_label, cause) => {
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			await expect(
				fail("apps.getBySlugWithTools", new Error("secret SQL", { cause })),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				message: "Database temporarily unavailable; retry shortly",
				data: { reason: "database_unavailable" },
			});
			expect(log.mock.calls[0]?.[1]).toHaveProperty(
				"reason",
				"database_unavailable",
			);
			expect(JSON.stringify(log.mock.calls)).not.toContain("secret SQL");
		},
	);

	it("keeps a non-connection Postgres error a 500", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const cause = Object.assign(new Error('relation "apps" does not exist'), {
			code: "42P01",
		});
		const error = new Error("Connection terminated unexpectedly in SQL text", {
			cause,
		});
		await expect(fail("apps.getBySlugWithTools", error)).rejects.toBe(error);
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
		});
	});

	it("classifies a Durable Object reset as retryable unavailability", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const reset = Object.assign(
			new Error("Durable Object reset because its code was updated."),
			{ durableObjectReset: true },
		);
		await expect(
			fail("workItems.heartbeatAttempt", reset),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			data: { reason: "durable_object_reset" },
		});
	});

	it("logs a stable reason code only when it is a short machine token", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const forbid = (reason: string) =>
			fail(
				"apps.list",
				createReasonedError(ErrorCodes.FORBIDDEN, reason, "free text"),
			).catch(() => {});
		await forbid("org_scope_missing");
		await forbid("Bearer sk_live free text");
		await expect(
			fail(
				"connections.fetchOrgToken",
				createUnavailableError(
					"credential_lookup_unavailable",
					"secret lookup text",
					"tenant_latest:500",
				),
			),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });

		expect(warn.mock.calls[0]?.[1]).toHaveProperty(
			"reason",
			"org_scope_missing",
		);
		expect(warn.mock.calls[1]?.[1]).not.toHaveProperty("reason");
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			reason: "credential_lookup_unavailable",
			reasonDetail: "tenant_latest:500",
		});
		const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls]);
		expect(logged).not.toContain("sk_live");
		expect(logged).not.toContain("secret lookup text");
	});

	it("logs only the Work Item ID from a specification conflict request", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			fail(
				"workItems.updateSpecification",
				createError(ErrorCodes.CONFLICT, "Work changed before update"),
				{
					id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
					title: "private Work title",
				},
			),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(warn.mock.calls[0]?.[1]).toHaveProperty(
			"workItemId",
			"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("private Work title");
	});

	it("does not log input, error messages, or non-Error throws", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
		const secret = "sk_live_should_never_reach_logs";
		const error = createError(
			ErrorCodes.BAD_REQUEST,
			`invalid token ${secret}`,
		);
		const thrown = { body: `Bearer ${secret}` };

		await expect(fail("apps.create", error, { prompt: secret })).rejects.toBe(
			error,
		);
		await expect(fail("apps.sync", thrown)).rejects.toBe(thrown);

		expect(warn).toHaveBeenCalled();
		expect(errorLog).toHaveBeenCalled();
		const serializedLog = JSON.stringify([
			...warn.mock.calls,
			...errorLog.mock.calls,
		]);
		expect(serializedLog).not.toContain(secret);
	});
});

it("uses only error codes with a standard oRPC HTTP status", () => {
	const unmapped = Object.values(ErrorCodes).filter(
		(code) => !Object.hasOwn(COMMON_ERROR_STATUSES, code),
	);
	expect(unmapped).toEqual([]);
});

const userContext = (user: Partial<NonNullable<BaseContext["user"]>> = {}) => ({
	authType: "user" as const,
	user: { sub: "user-1", ...user },
});
const apiKeyContext = (...scopes: string[]) => ({
	authType: "apikey" as const,
	apiKey: { id: "key-1", name: "key", organizationId: "org-1", scopes },
});
const m2mContext = (scope: string) => ({
	authType: "m2m" as const,
	serviceAccount: { clientId: "service-1", scope },
});

describe("procedure scope enforcement", () => {
	it("denies an OIDC user without the procedure scope but not a Descope session", async () => {
		const write = runProcedure(
			testProcedure.use(createScopeMiddleware("apps:write")).handler(ok),
		);
		await expect(
			write({ ...userContext(), oidcScopes: ["apps:read"] }),
		).rejects.toMatchObject(forbidden);
		await expect(
			write({ ...userContext(), oidcScopes: ["apps:write"] }),
		).resolves.toBe("ok");
		await expect(write(userContext())).resolves.toBe("ok");
	});

	it.each([
		[apiKeyContext("platform:admin"), "apps:write"],
		[m2mContext("platform:admin"), "apps:write"],
		[apiKeyContext("mcp:content"), "mcp:content.read"],
	])("rejects broader or insufficient grants for %j → %s", (context, scope) => {
		expect(hasRequiredScope(context, scope)).toBe(false);
	});

	it("does not let a tedi JWT admin or wildcard scope stand in for an exact scope", () => {
		const permits = (...tediScopes: string[]) =>
			hasRequiredScope({ authType: "tedi", tediScopes }, "apps:write");
		expect(permits("apps:write")).toBe(true);
		expect(permits("platform:admin", "*")).toBe(false);
	});
});

describe("composite two-plane authorization", () => {
	const read = runProcedure(testProcedure.use(AUTHZ.appsRead).handler(ok));

	it.each([
		["users", userContext({ permissions: ["apps:read"] }), userContext()],
		["API keys", apiKeyContext("apps:read"), apiKeyContext("apps:write")],
		[
			"service bindings",
			{ authType: "service-binding", tediScopes: ["apps:read"] },
			{ authType: "service-binding" },
		],
	] satisfies [string, Partial<BaseContext>, Partial<BaseContext>][])(
		"denies %s without procedure authority",
		async (_label, allowed, denied) => {
			await expect(read(allowed)).resolves.toBe("ok");
			await expect(read(denied)).rejects.toMatchObject(forbidden);
		},
	);

	it("does not refuse a binding carrying verified MCP tool delegation", async () => {
		await expect(
			read({
				authType: "service-binding",
				serviceBindingAuthorization: {
					source: "mcp-tool",
					toolId: "apps:list",
				},
			}),
		).resolves.toBe("ok");
	});

	it("does not treat settings administration as platform admin", async () => {
		const platform = runProcedure(
			testProcedure.use(AUTHZ.platformAdmin).handler(ok),
		);
		await expect(
			platform(userContext({ roles: ["platform-admin"] })),
		).resolves.toBe("ok");
		await expect(
			platform(userContext({ scope: "platform:admin" })),
		).resolves.toBe("ok");
		await expect(
			platform(userContext({ scope: "mcp:settings.admin" })),
		).rejects.toMatchObject(forbidden);
	});

	it("does not honor home-tenant token permissions under a cross-tenant override", async () => {
		const override = { crossTenantOverrideActive: true };
		await expect(
			read({
				...override,
				...userContext({ permissions: ["apps:read"], roles: ["owner"] }),
			}),
		).rejects.toMatchObject(forbidden);
		await expect(
			read({ ...override, ...userContext(), userRole: "owner" }),
		).resolves.toBe("ok");
	});

	it("denies a demoted admin whose token still claims team management", async () => {
		const manageTeam = runProcedure(
			testProcedure.use(withPermission("team:manage")).handler(ok),
		);
		const token = userContext({
			permissions: ["team:manage"],
			roles: ["admin"],
		});
		await expect(manageTeam({ ...token, userRole: "admin" })).resolves.toBe(
			"ok",
		);
		await expect(
			manageTeam({ ...token, userRole: "member" }),
		).rejects.toMatchObject(forbidden);
	});

	it("refuses an omitted or empty human authorization declaration", () => {
		if (false) {
			// @ts-expect-error A missing human plane must not compile.
			withAuthorization(null, "apps:read");
		}
		expect(() => withAuthorization([] as never, "apps:read")).toThrow();
		expect(() =>
			withAuthorization({ anyOf: [] as never }, "apps:read"),
		).toThrow();
		expect(() =>
			withAuthorization(
				{ handlerOwnedUserAuthorization: "too short" },
				"apps:read",
			),
		).toThrow();
	});

	describe("handler-owned human authorization", () => {
		const run = runProcedure(
			testProcedure
				.use(
					withAuthorization(
						{
							handlerOwnedUserAuthorization:
								"The handler binds the record to the authenticated subject.",
						},
						"mcp:work.write",
						"work:steer",
					),
				)
				.handler(ok),
		);

		it("does not lock a human out of an identity-bound handler for lacking token permissions", async () => {
			await expect(run(userContext())).resolves.toBe("ok");
		});

		it.each(["work:steer", "mcp:work.write"])(
			"does not refuse a binding holding %s",
			async (scope) => {
				await expect(
					run({ authType: "service-binding", tediScopes: [scope] }),
				).resolves.toBe("ok");
			},
		);

		it.each([
			{ authType: "service-binding", tediScopes: ["work:accept"] },
			{ authType: "tedi", tediScopes: ["work:steer"] },
			apiKeyContext("work:steer"),
			m2mContext("work:steer"),
			{ ...userContext(), oidcScopes: ["work:steer"] },
		] satisfies Partial<BaseContext>[])(
			"denies inadequate steering authority: %j",
			async (context) => {
				await expect(run(context)).rejects.toMatchObject(forbidden);
			},
		);
	});
});

describe("exact API-key scope authorization", () => {
	const run = runProcedure(
		testProcedure.use(withExactApiKeyScope("os:fleet-run")).handler(ok),
	);

	it("does not refuse an API key holding the literal fleet scope", async () => {
		await expect(run(apiKeyContext("os:fleet-run"))).resolves.toBe("ok");
	});

	it.each([
		apiKeyContext(),
		apiKeyContext("os:fleet-run", "*"),
		apiKeyContext("os:fleet-run", "platform:admin"),
		userContext({ roles: ["platform-admin"] }),
		{ authType: "service-binding", serviceBinding: { caller: "trusted" } },
	] satisfies Partial<BaseContext>[])(
		"rejects broader or ineligible credentials: %j",
		async (context) => {
			await expect(run(context)).rejects.toMatchObject(forbidden);
		},
	);
});

it("does not disable output validation on the unwrapped procedure", async () => {
	const malformedProcedure = os
		.output(z.object({ n: z.number() }))
		.handler(() => ({ n: "not-a-number" }) as unknown as { n: number });

	await expect(
		call(malformedProcedure, undefined, { context: {} }),
	).rejects.toThrow(/output validation/i);
	await expect(
		call(skipOutputValidation(malformedProcedure), undefined, { context: {} }),
	).resolves.toEqual({ n: "not-a-number" });
});

it("blocks demo sending before authentication or any handler runs", async () => {
	const reached = vi.fn(ok);
	const act = withTestAuth
		.input(z.object({ action: z.string() }))
		.handler(reached);
	const path = ["workInteractions", "outbound", "act"];
	const context = {
		url: new URL("https://api/rpc/workInteractions/outbound/act"),
		env: { TEDIX_DEMO_SENDING_OFF: "true" },
		headers: new Headers(),
		db: {},
	} as unknown as BaseContext;
	await expect(
		call(act, { action: "approve_send" }, { context, path }),
	).rejects.toMatchObject(forbidden);
	expect(reached).not.toHaveBeenCalled();
});

describe("approved tool role authority", () => {
	const guarded = withTestAuth
		.use(createScopeMiddleware("settings:write"))
		.handler(({ context }) => context);
	function context(principal = "mcp-edge", scopes = "settings:write") {
		return {
			env: {},
			db: {},
			organizationId: "fictional-org",
			serviceBindingPrincipal: principal,
			url: new URL("https://api/rpc/organizations/update"),
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Acting-User": "requester",
				"X-Tedix-Tedi-Scopes": scopes,
				"X-Tedix-Approved-Tool-User": "approver",
			}),
		} as unknown as BaseContext;
	}
	const run = (ctx: BaseContext) => call(guarded, undefined, { context: ctx });
	it("keeps an approved tool on the machine authorization plane", async () => {
		const member = personalAuthMocks.getMemberByUserId;
		member.mockResolvedValueOnce({ role: "owner", status: "active" });
		await expect(run(context())).resolves.toMatchObject({
			userRole: "owner",
			approvedToolUserId: "approver",
			authType: "service-binding",
		});
		member.mockResolvedValueOnce({ role: "admin", status: "active" });
		const ctx = context("mcp-edge", "work:write");
		await expect(run(ctx)).rejects.toMatchObject(forbidden);
		expect(ctx.approvedToolUserId).toBe("approver");
		expect(ctx.user).toBeUndefined();
	});
	it("refuses a role grant from another service", async () => {
		await expect(run(context("other-worker"))).rejects.toMatchObject(forbidden);
	});
});
